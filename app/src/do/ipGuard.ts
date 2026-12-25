// Standby — Durable Object: per-IP sliding-window rate limiter.
// Keyed by idFromName(site_id + ':' + ip_hash) so one chatty IP can't be
// confused with session-scoped limits, and a leaked HMAC digest can't allow
// global linkability (HMAC, not bare SHA-256; raw IPs are never stored).

import { DurableObject } from 'cloudflare:workers';

export interface RateResult {
  allowed: boolean;
  retryAfterMs?: number;
}

export class IpGuard extends DurableObject {
  async init(): Promise<void> {
    await this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS rate_windows (
      key TEXT NOT NULL,
      ts INTEGER NOT NULL
    )`);
    await this.ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS idx_rate ON rate_windows(key, ts)`);
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade') !== 'websocket') {
      return new Response('expected websocket', { status: 426 });
    }
    return new Response(null, { status: 101 });
  }

  /** Sliding window over timestamps in DO SQLite (NOT in-memory): the
   *  isolate may hibernate or die between requests. */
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
}
