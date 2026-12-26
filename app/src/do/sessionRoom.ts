// Standby — Durable Object: one SessionRoom per chat session.
// Hibernation API (import { DurableObject } from "cloudflare:workers"):
// sockets stay open across isolates; state lives ONLY in this.ctx storage /
// SQLite and WebSocket attachments — NEVER in a Map on `this`.
//
// Free-tier quota math (cite-exact): DO free tier = 100k requests/day +
// 13,000 GB-s/day duration. Hibernation-eligible idle is NOT billed
// duration, so 100 concurrent idle sockets cost ~0 duration. Incoming
// WebSocket messages bill at 20:1 (100 frames ≈ 5 billed requests);
// setWebSocketAutoResponse pings add no wall-clock time.
//
// D1 stays the single source of truth for message history. The DO buffers
// owner-reply events in its SQLite log and the Worker flushes them to D1 in
// ONE batch per flush (every 20 events) — paying rows-written once per
// batch, not once per message. D1 rows-written free allowance is
// 100k/day and every per-message DO→D1 write burns it; batching divides
// the cost by N.

import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../lib/types';
import type { MediaRef } from '../lib/media';

export interface RateResult {
  allowed: boolean;
  retryAfterMs?: number;
}

export interface RoomEvent {
  type: 'owner_message' | 'system';
  text: string;
  message_id: string | null;
  telegram_message_id: number | null;
  media: MediaRef | null;
  seq: number;
  created_at: string;
}

interface SocketAttachment {
  session_id: string;
  connected_at: string;
}

export class SessionRoom extends DurableObject {
  // ---- schema ----
  async init(): Promise<void> {
    await this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      text TEXT NOT NULL,
      message_id TEXT,
      telegram_message_id INTEGER,
      created_at TEXT NOT NULL
    )`);
    await this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS rate_windows (
      key TEXT NOT NULL,
      ts INTEGER NOT NULL
    )`);
    await this.ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS idx_rate ON rate_windows(key, ts)`);
    // Pass 17: media columns on live DOs (ALTER is idempotent-guarded —
    // DOs created before Pass 17 lack them; new DOs get them at CREATE).
    const cols = this.ctx.storage.sql
      .exec(`PRAGMA table_info(events)`)
      .toArray()
      .map((r) => String((r as Record<string, unknown>).name));
    if (!cols.includes('media_id')) {
      await this.ctx.storage.sql.exec(`ALTER TABLE events ADD COLUMN media_id TEXT`);
      await this.ctx.storage.sql.exec(`ALTER TABLE events ADD COLUMN media_w INTEGER`);
      await this.ctx.storage.sql.exec(`ALTER TABLE events ADD COLUMN media_h INTEGER`);
    }
    // Pass 19: kind/name/dur on live DOs (same idempotent guard).
    if (!cols.includes('media_kind')) {
      await this.ctx.storage.sql.exec(`ALTER TABLE events ADD COLUMN media_kind TEXT`);
      await this.ctx.storage.sql.exec(`ALTER TABLE events ADD COLUMN media_name TEXT`);
      await this.ctx.storage.sql.exec(`ALTER TABLE events ADD COLUMN media_dur INTEGER`);
    }
  }

  // ---- WebSocket upgrade (hibernation) ----
  async fetch(request: Request): Promise<Response> {
    await this.init();
    if (request.headers.get('upgrade') !== 'websocket') {
      return new Response('expected websocket', { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];

    // The SECOND argument is the serializer tag: getWebSockets(tag) later
    // returns only this session's sockets. NO server.accept() anywhere —
    // that pins the DO in memory and defeats hibernation.
    this.ctx.acceptWebSocket(server, ['session']);

    // Heartbeat WITHOUT waking the DO: the runtime answers app-level pings
    // itself; hibernating sockets stay hibernated.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));

    // Replay the last 50 events so a fresh connect catches up immediately.
    const events = await this.eventsAfter(0);
    server.send(JSON.stringify({ type: 'hello', events }));
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---- hibernation handlers ----
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
    if (text === 'ping') return; // auto-answered by the runtime
    // Client frames (typing indicators etc.) are tolerated but never stored:
    // state lives only in serializeAttachment / DO storage, never in Maps.
    const att = this.getAttachment(ws);
    if (att) ws.serializeAttachment(att); // touch to persist
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    // Attachments die with the socket; nothing else to clean.
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  async webSocketError(_ws: WebSocket, _err: unknown): Promise<void> {
    // The runtime closes the socket; attachments clean up implicitly.
  }

  private getAttachment(ws: WebSocket): SocketAttachment | null {
    try {
      return ws.deserializeAttachment() as SocketAttachment;
    } catch {
      return null;
    }
  }

  // ---- fan-out API (called by the Worker over a stub) ----

  /** Ephemeral typing broadcast (Pass 20): a frame to live sockets only —
   *  never stored in the event log (that log is the durable owner-message
   *  ledger; typing is presence, and presence dies with the socket — a
   * reconnect catches up on MESSAGES, never on typing). Zero D1, zero
   * storage: this call cannot cost a write anywhere. */
  async pushTyping(): Promise<void> {
    const frame = JSON.stringify({ type: 'typing' });
    for (const ws of this.ctx.getWebSockets('session')) {
      try {
        ws.send(frame);
      } catch {
        // dead socket; close handler cleans up
      }
    }
  }

  async pushOwnerMessage(
    text: string,
    messageId: string,
    telegramMessageId: number | null,
    media?: MediaRef | null,
  ): Promise<void> {
    await this.init();
    const m = media ?? null;
    this.ctx.storage.sql.exec(
      `INSERT INTO events (type, text, message_id, telegram_message_id, media_id, media_w, media_h, media_kind, media_name, media_dur, created_at)
       VALUES ('owner_message', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      text,
      messageId,
      telegramMessageId,
      m?.id ?? null,
      m?.w ?? null,
      m?.h ?? null,
      m?.kind ?? null,
      m?.name ?? null,
      m?.dur ?? null,
      new Date().toISOString(),
    );
    const row = this.ctx.storage.sql
      .exec(`SELECT seq FROM events ORDER BY seq DESC LIMIT 1`)
      .toArray()[0] as { seq: number } | undefined;
    const seq = Number(row?.seq ?? 0);
    const frame = JSON.stringify({
      type: 'owner_message',
      text,
      message_id: messageId,
      telegram_message_id: telegramMessageId,
      media: m,
      seq,
    });
    // getWebSockets(tag) returns only this session's sockets; zero sockets →
    // just store, the poll fallback still works.
    for (const ws of this.ctx.getWebSockets('session')) {
      try {
        ws.send(frame);
      } catch {
        // dead socket; close handler cleans up
      }
    }
  }

  /** Catch-up for reconnects: events with seq > requested, capped 50.
   *  seq is monotonic (AUTOINCREMENT) so catch-up is exactly-once. */
  async eventsAfter(seq: number): Promise<RoomEvent[]> {
    await this.init();
    const rows = this.ctx.storage.sql
      .exec(`SELECT seq, type, text, message_id, telegram_message_id, media_id, media_w, media_h, media_kind, media_name, media_dur, created_at
             FROM events WHERE seq > ? ORDER BY seq ASC LIMIT 50`, seq)
      .toArray();
    return rows.map((r) => {
      const row = r as Record<string, unknown>;
      const type = String(row.type);
      return {
        type: type === 'owner_message' ? ('owner_message' as const) : ('system' as const),
        text: String(row.text),
        message_id: row.message_id === null ? null : String(row.message_id),
        telegram_message_id: row.telegram_message_id === null ? null : Number(row.telegram_message_id),
        media: row.media_id === null || row.media_id === undefined
          ? null
          : {
              id: String(row.media_id),
              w: Number(row.media_w ?? 0),
              h: Number(row.media_h ?? 0),
              kind: (row.media_kind ?? 'photo') as MediaRef['kind'],
              name: row.media_name === null || row.media_name === undefined ? null : String(row.media_name),
              dur: row.media_dur === null || row.media_dur === undefined ? null : Number(row.media_dur),
            },
        seq: Number(row.seq),
        created_at: String(row.created_at),
      };
    });
  }

  /** Authoritative sliding-window rate limiter over DO SQLite (not memory).
   *  Used by the Worker for per-session checks (10/min, 100/h, 1000/day). */
  async rateLimit(key: string, limit: number, windowMs: number): Promise<RateResult> {
    await this.init();
    const now = Date.now();
    const cutoff = now - windowMs;
    this.ctx.storage.sql.exec(`DELETE FROM rate_windows WHERE key = ? AND ts < ?`, key, cutoff);
    const count = Number(
      (this.ctx.storage.sql
        .exec(`SELECT COUNT(*) AS c FROM rate_windows WHERE key = ?`, key)
        .toArray()[0] as { c: number } | undefined)?.c ?? 0,
    );
    if (count >= limit) {
      const oldest = this.ctx.storage.sql
        .exec(`SELECT MIN(ts) AS m FROM rate_windows WHERE key = ?`, key)
        .toArray()[0] as { m: number | null } | undefined;
      const oldestTs = Number(oldest?.m ?? now);
      return { allowed: false, retryAfterMs: Math.max(1, oldestTs + windowMs - now) };
    }
    this.ctx.storage.sql.exec(`INSERT INTO rate_windows (key, ts) VALUES (?, ?)`, key, now);
    return { allowed: true };
  }

  /** New-session cooldown helper: N messages allowed in the first window. */
  async cooldownCheck(limit: number, windowMs: number): Promise<RateResult> {
    return this.rateLimit('__new_session', limit, windowMs);
  }
}
