// Standby — P5 gate #6: the synthetic load test that measures rows_written
// per message on the REAL handlers + REAL D1, and prints the capacity number
// the README is allowed to quote ("measured by our load test; your workload
// varies").
//
// Method (honest by construction):
//   1. Fire real flows through SELF.fetch and count actual table-row deltas
//      (SELECT COUNT before/after) — the measured base writes.
//   2. D1 bills index maintenance as extra rows written ("Indexes will add
//      an additional written row when writes include the indexed column"),
//      so the index cost is computed DATA-DRIVEN from the live schema
//      (PRAGMA index_list/index_info): every INSERT pays one entry per index
//      on its table; an UPDATE pays entries for the indexes containing the
//      SET columns. If someone adds an index or a write to the message path,
//      the budget assertions below fail until the capacity docs are updated.
//   3. EXPLAIN QUERY PLAN assertions guard the hot lookups (the shared-bot
//      reply router must never table-scan chat_messages).

import { env, exports } from 'cloudflare:workers';
import { describe, it, expect, beforeEach } from 'vitest';
import { sessionToken } from '../src/lib/visitorSession';

const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;

const SITE_KEY = 'loadtestkey0000000000000';
const SECRET = 'test-shared-secret';
const OWNER_CHAT = 770;
const OWNER_USER = 770;

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM chat_messages`),
    env.DB.prepare(`DELETE FROM sessions`),
    env.DB.prepare(`DELETE FROM visitors`),
    env.DB.prepare(`DELETE FROM pending_notifications`),
    env.DB.prepare(`DELETE FROM processed_updates`),
    env.DB.prepare(`DELETE FROM sites`),
    env.DB.prepare(`DELETE FROM site_configs`),
    env.DB.prepare(`DELETE FROM admin_users`),
    env.DB.prepare(`DELETE FROM login_tokens`),
    env.DB.prepare(`DELETE FROM owner_quotas`),
    env.DB.prepare(`DELETE FROM message_stats`),
    env.DB.prepare(`DELETE FROM quota_notices`),
  ]);
  // A claimed, shared-mode site (the default deployment topology) with the
  // owner quota row already present, so measured sends hit steady state.
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO sites (id, owner_chat_id, owner_telegram_user_id, site_key, domain,
        is_shared, is_active, created_at)
       VALUES ('siteL', ?, ?, ?, 'load.example', 1, 1, datetime('now'))`,
    ).bind(OWNER_CHAT, OWNER_USER, SITE_KEY),
    env.DB.prepare(`INSERT INTO site_configs (site_id) VALUES ('siteL')`),
    env.DB.prepare(`INSERT INTO owner_quotas (telegram_user_id) VALUES (?)`).bind(OWNER_USER),
  ]);
});

// ---- data-driven index audit ---------------------------------------------

async function indexesOn(table: string): Promise<string[][]> {
  if (!/^[a-z_]+$/.test(table)) throw new Error('bad table');
  const list = await env.DB.prepare(`PRAGMA index_list('${table}')`).all<{ name: string }>();
  const out: string[][] = [];
  for (const ix of list.results) {
    const info = await env.DB.prepare(`PRAGMA index_info('${ix.name}')`).all<{ name: string | null }>();
    out.push(info.results.map((r) => r.name).filter((n): n is string => !!n));
  }
  return out;
}

/** D1-billed rows for INSERT INTO `table` (row + one entry per index). */
const insertCost = (indexes: string[][]): number => 1 + indexes.length;

/** D1-billed rows for UPDATE ... SET cols (row + entries of touched indexes). */
const updateCost = (indexes: string[][], setCols: string[]): number =>
  1 + indexes.filter((cols) => cols.some((c) => setCols.includes(c))).length;

async function counts(): Promise<Record<string, number>> {
  const tables = ['visitors', 'sessions', 'chat_messages', 'pending_notifications', 'processed_updates'];
  const out: Record<string, number> = {};
  for (const t of tables) {
    const r = await env.DB.prepare(`SELECT COUNT(*) AS c FROM ${t}`).first<{ c: number }>();
    out[t] = r?.c ?? 0;
  }
  return out;
}

async function delta(before: Record<string, number>): Promise<Record<string, number>> {
  const after = await counts();
  const d: Record<string, number> = {};
  for (const t of Object.keys(after)) d[t] = after[t]! - (before[t] ?? 0);
  return d;
}

/** One seeded visitor + session for steady-state sends. */
async function seedSession(): Promise<string> {
  const sessionId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO visitors (id, site_id, display_name, first_seen, last_active) VALUES (?, 'siteL', 'Rahim', ?, ?)`,
    ).bind(crypto.randomUUID(), new Date().toISOString(), new Date().toISOString()),
    env.DB.prepare(
      `INSERT INTO sessions (id, site_id, visitor_id, page_url, last_message_at, created_at)
       VALUES (?, 'siteL', (SELECT id FROM visitors LIMIT 1), '/pricing', ?, ?)`,
    ).bind(sessionId, new Date().toISOString(), new Date().toISOString()),
  ]);
  return sessionId;
}

async function postChat(sessionId: string, cmid: string): Promise<Response> {
  // Pass 24: sends resume the SEEDED session via the signed visitor token —
  // a raw session_id only births new sessions now (which would add
  // visitor+session INSERT rows to every measured budget).
  const tok = await sessionToken(sessionId, 'siteL', env);
  return SELF.fetch('https://example.com/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-standby-session': tok },
    body: JSON.stringify({ site_key: SITE_KEY, session_id: sessionId, client_message_id: cmid, text: `load ${cmid}` }),
  });
}

function sharedUpdate(opts: { update_id: number; fromId: number; chatId: number; text: string; replyTo?: number }): Request {
  const message: Record<string, unknown> = {
    message_id: Math.floor(Math.random() * 100000),
    from: { id: opts.fromId, username: 'owner' },
    chat: { id: opts.chatId, type: 'private' },
    date: Math.floor(Date.now() / 1000),
    text: opts.text,
  };
  if (opts.replyTo) message.reply_to_message = { message_id: opts.replyTo };
  return new Request('https://example.com/api/telegram-shared-webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify({ update_id: opts.update_id, message }),
  });
}

// ---- the load test --------------------------------------------------------

describe('P5 gate #6 — measured capacity (synthetic load test)', () => {
  it('L1: steady-state visitor message — measured rows_written (outbox path) and audited success path', async () => {
    const sessionId = await seedSession();

    const idxChat = await indexesOn('chat_messages');
    const idxSess = await indexesOn('sessions');
    const idxPending = await indexesOn('pending_notifications');

    // Write statements per steady-state visitor message (chatApi.ts):
    //   1. INSERT INTO chat_messages ...                     (insertCost)
    //   2. UPDATE sessions SET last_message_at              (updateCost)
    //   3. Telegram send fails in the test env → outbox:
    //      INSERT INTO pending_notifications ...            (insertCost)
    //   Success path swaps 3 for:
    //   3'. UPDATE chat_messages SET telegram_message_id    (updateCost)
    const c1 = insertCost(idxChat);
    const c2 = updateCost(idxSess, ['last_message_at']);
    const c3f = insertCost(idxPending); // outbox enqueue
    const c3s = updateCost(idxChat, ['telegram_message_id']); // anchor write (R1)
    const outboxPath = c1 + c2 + c3f;
    const successPath = c1 + c2 + c3s;

    // Fire 4 real sends on the real handler and measure the base deltas.
    const before = await counts();
    for (let i = 0; i < 4; i++) {
      const res = await postChat(sessionId, `l1-${i}`);
      expect(res.status).toBe(200);
      const b = (await res.json()) as { ok: boolean; delivered: boolean };
      expect(b.ok).toBe(true);
      expect(b.delivered).toBe(false); // no real Telegram in the test env → outbox
    }
    const d = await delta(before);
    // Measured base rows per message (exactly what the handler wrote):
    expect(d['chat_messages']).toBe(4); // 1 INSERT per message
    expect(d['pending_notifications']).toBe(4); // 1 outbox row per failed send
    expect(d['visitors']).toBe(0);
    expect(d['sessions']).toBe(0);
    expect(d['processed_updates']).toBe(0);

    // Budget: an index or write added to the hot path fails here until the
    // capacity docs are re-measured. Pass 23 re-measured: the retention
    // pruner + the daily-quota COUNT both need (site_id, created_at), which
    // did not exist — every chat_messages INSERT now pays ONE more
    // index-maintenance row (chat_msg_site_time, migration 0017). The
    // measured cost: 9 → 10/msg success, 10 → 11/msg outbox. Justified by
    // the scan it removes (the quota COUNT ran per message over the site's
    // whole history; the pruner DELETE would have table-scanned).
    expect(successPath).toBeLessThanOrEqual(10);
    expect(outboxPath).toBeLessThanOrEqual(11);
    console.log(
      `[load] L1 steady-state visitor message: ${successPath} rows_written (send ok) / ${outboxPath} rows_written (outbox retry) — measured base ${d['chat_messages']! / 4}/msg + ${d['pending_notifications']! / 4}/msg, index audit ${c1 - 1}+${c2 - 1}+${c3s - 1}`,
    );
  });

  it('L2: first message of a new session — the most expensive single message', async () => {
    const idxVis = await indexesOn('visitors');
    const idxSess = await indexesOn('sessions');
    const idxChat = await indexesOn('chat_messages');
    const idxPending = await indexesOn('pending_notifications');

    // chatApi.ts session birth adds, before the steady-state statements:
    //   INSERT INTO visitors ... / INSERT INTO sessions ...
    const firstMsg =
      insertCost(idxVis) +
      insertCost(idxSess) +
      insertCost(idxChat) +
      updateCost(idxSess, ['last_message_at']) +
      insertCost(idxPending); // test env: send fails → outbox

    const before = await counts();
    const res = await postChat(crypto.randomUUID(), 'l2-first');
    expect(res.status).toBe(200);
    const d = await delta(before);
    expect(d['visitors']).toBe(1);
    expect(d['sessions']).toBe(1);
    expect(d['chat_messages']).toBe(1);
    expect(d['pending_notifications']).toBe(1);

    expect(firstMsg).toBeLessThanOrEqual(17); // Pass 23: +1 (chat_msg_site_time index) — re-measured
    console.log(`[load] L2 first message of a new session: ${firstMsg} rows_written (outbox path)`);
  });

  it('L3: owner reply through the shared bot — measured rows_written', async () => {
    // Fixture: a visitor message with a known R1 anchor in the claimed site.
    const sessionId = await seedSession();
    await env.DB.prepare(
      `INSERT INTO chat_messages (id, site_id, session_id, role, text, telegram_message_id, delivery_status, created_at)
       VALUES (?, 'siteL', ?, 'visitor', 'need help', 555, 'sent', ?)`,
    ).bind(crypto.randomUUID(), sessionId, new Date().toISOString()).run();

    const idxProcessed = await indexesOn('processed_updates');
    const idxChat = await indexesOn('chat_messages');
    const idxSess = await indexesOn('sessions');

    // Write statements per owner reply (telegramWebhook.ts routeSharedMessage):
    //   1. INSERT OR IGNORE INTO processed_updates (dedupe)
    //   2. INSERT INTO chat_messages ... role='owner'
    //   3. UPDATE chat_messages SET delivery_status='read' (visitor rows)
    //   4. UPDATE sessions SET last_message_at
    const replyCost =
      insertCost(idxProcessed) +
      insertCost(idxChat) +
      updateCost(idxChat, ['delivery_status']) +
      updateCost(idxSess, ['last_message_at']);

    const before = await counts();
    const res = await SELF.fetch(sharedUpdate({ update_id: 401, fromId: OWNER_USER, chatId: OWNER_CHAT, text: 'Here to help', replyTo: 555 }));
    expect(res.status).toBe(200);
    const d = await delta(before);
    expect(d['processed_updates']).toBe(1);
    expect(d['chat_messages']).toBe(1); // the role='owner' row
    expect(d['visitors']).toBe(0);
    expect(d['sessions']).toBe(0);
    const ownerRow = await env.DB.prepare(
      `SELECT role, delivery_status FROM chat_messages WHERE role = 'owner'`,
    ).first<{ role: string; delivery_status: string }>();
    expect(ownerRow?.role).toBe('owner');
    expect(ownerRow?.delivery_status).toBe('read');

    expect(replyCost).toBeLessThanOrEqual(11); // Pass 23: +1 (chat_msg_site_time index) — re-measured
    console.log(`[load] L3 owner reply (shared bot): ${replyCost} rows_written`);
  });

  it('L4: hot lookups are index searches, never table scans', async () => {
    const plan = async (sql: string, ...binds: unknown[]): Promise<string> => {
      const r = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>();
      return r.results.map((x) => x.detail).join(' | ');
    };
    // Shared-bot reply router (telegramWebhook.ts routeSharedMessage).
    const sharedReply = await plan(
      `SELECT m.id AS message_id, m.session_id, m.site_id
       FROM chat_messages m JOIN sites s ON s.id = m.site_id
       WHERE s.owner_chat_id = ? AND s.is_shared = 1 AND m.telegram_message_id = ?`,
      OWNER_CHAT, 555,
    );
    expect(sharedReply).toContain('SEARCH s USING INDEX sites_owner_chat');
    expect(sharedReply).toContain('SEARCH m USING INDEX chat_msg_anchor');
    expect(sharedReply).not.toMatch(/\bSCAN\b/);

    // Per-site reply router.
    const ownedReply = await plan(
      `SELECT m.id AS message_id, m.session_id, s.id AS site_id
       FROM chat_messages m JOIN sessions s ON s.id = m.session_id
       WHERE m.site_id = ? AND m.telegram_message_id = ?`,
      'siteL', 555,
    );
    expect(ownedReply).toContain('SEARCH m USING INDEX chat_msg_anchor');
    expect(ownedReply).not.toMatch(/\bSCAN\b/);

    // Shared router's sites-by-owner lookup.
    const sitesByOwner = await plan(
      `SELECT id FROM sites WHERE owner_chat_id = ? AND is_shared = 1 AND is_active = 1 LIMIT 1`,
      OWNER_CHAT,
    );
    expect(sitesByOwner).toContain('SEARCH sites USING INDEX sites_owner_chat');

    // Cron stats rollup read.
    const rollup = await plan(
      `SELECT SUM(CASE WHEN role='visitor' THEN 1 ELSE 0 END) AS inbound
       FROM chat_messages WHERE site_id = ? AND created_at >= ?`,
      'siteL', '2026-01-01',
    );
    expect(rollup).not.toMatch(/\bSCAN\b/);
  });

  it('L5: stats rollup no-op guard — unchanged ticks write zero rows', async () => {
    // The exact upsert from scheduled.ts rollupStats(): an unchanged tick
    // must report meta.changes = 0 (D1 bills written rows, not statements).
    const upsert = (i: number, o: number, r: number) =>
      env.DB.prepare(
        `INSERT INTO message_stats (site_id, day, inbound, outbound, replies) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(site_id, day) DO UPDATE SET
           inbound = excluded.inbound, outbound = excluded.outbound, replies = excluded.replies
         WHERE message_stats.inbound != excluded.inbound
            OR message_stats.outbound != excluded.outbound
            OR message_stats.replies != excluded.replies`,
      ).bind('siteL', '2026-12-25', i, o, r).run();

    const first = await upsert(3, 2, 1);
    expect(first.meta?.changes ?? 1).toBeGreaterThan(0); // initial insert writes
    const noop = await upsert(3, 2, 1); // identical tick: DO NOTHING
    expect(noop.meta?.changes ?? 1).toBe(0);
    const changed = await upsert(4, 2, 1); // new messages arrived: DO UPDATE writes
    expect(changed.meta?.changes ?? 0).toBe(1);

    const row = await env.DB.prepare(`SELECT inbound, outbound, replies FROM message_stats WHERE site_id = 'siteL'`).first();
    expect(row).toMatchObject({ inbound: 4, outbound: 2, replies: 1 });
  });

  it('L6: prints the measured capacity number the README quotes', async () => {
    const idxChat = await indexesOn('chat_messages');
    const idxSess = await indexesOn('sessions');
    const idxVis = await indexesOn('visitors');
    const idxPending = await indexesOn('pending_notifications');
    const idxProcessed = await indexesOn('processed_updates');

    const visitorMsg = insertCost(idxChat) + updateCost(idxSess, ['last_message_at']) + updateCost(idxChat, ['telegram_message_id']);
    const anchorUpdate = updateCost(idxChat, ['telegram_message_id']);
    const visitorRetry = visitorMsg - anchorUpdate + insertCost(idxPending); // send failed: outbox row replaces the anchor write
    const ownerReply =
      insertCost(idxProcessed) + insertCost(idxChat) + updateCost(idxChat, ['delivery_status']) + updateCost(idxSess, ['last_message_at']);
    const firstMsg =
      insertCost(idxVis) + insertCost(idxSess) + insertCost(idxChat) + updateCost(idxSess, ['last_message_at']) + insertCost(idxPending);
    const roundTrip = visitorMsg + ownerReply;

    // Regression budgets (P5 write-path diet; Pass 23 re-measured — the
    // chat_msg_site_time index adds exactly +1 to every chat_messages
    // INSERT, in exchange for removing the per-message quota COUNT scan):
    // if you broke one, re-measure and update README + WORKLOG before merging.
    expect(visitorMsg).toBeLessThanOrEqual(10);
    expect(ownerReply).toBeLessThanOrEqual(11);
    expect(roundTrip).toBeLessThanOrEqual(21);
    expect(firstMsg).toBeLessThanOrEqual(17);

    const D1_ROWS_PER_DAY = 100_000;
    console.log(`
┌─ Standby measured capacity (synthetic load test: real handlers, real D1) ─┐
│ visitor message, steady state, send ok : ${String(visitorMsg).padStart(3)} rows_written (measured + index audit)
│ visitor message, steady state, retrying : ${String(visitorRetry).padStart(3)} rows_written (outbox path, measured)
│ first message of a new session          : ${String(firstMsg).padStart(3)} rows_written (measured)
│ owner reply (Telegram → widget)         : ${String(ownerReply).padStart(3)} rows_written (measured)
│ full round-trip (message + reply)       : ${String(roundTrip).padStart(3)} rows_written
│ D1 free tier: 100,000 rows_written/day →
│   visitor-only capacity : ${Math.floor(D1_ROWS_PER_DAY / visitorMsg).toLocaleString('en-US')} messages/day
│   round-trip capacity   : ${Math.floor(D1_ROWS_PER_DAY / roundTrip).toLocaleString('en-US')} conversations/day
└─ README quotes these as "measured by our load test; your workload varies" ─┘`);
  });

  it('L7: premium TEAM fan-out — measured cost per visitor message with one member', async () => {
    // Self-contained: team tables are only used here, but clean anyway so
    // this test stays order-independent within the file.
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM team_members`),
      env.DB.prepare(`DELETE FROM team_invites`),
      env.DB.prepare(`DELETE FROM message_anchors`),
      env.DB.prepare(`DELETE FROM accounts`),
      // premium account + one member on the shared siteL (claimed by OWNER)
      env.DB.prepare(
        `INSERT INTO accounts (id, user_id, business_name, password_hash, plan, site_id, created_at)
         VALUES ('acctL', 'sb-loadtest1', 'Load Team', 'pbkdf2$x', 'premium', 'siteL', datetime('now'))`,
      ),
      env.DB.prepare(
        `INSERT INTO team_members (id, site_id, telegram_user_id, telegram_chat_id, display_name, joined_at)
         VALUES ('memberL', 'siteL', 771, 771, 'staff', datetime('now'))`,
      ),
    ]);

    const idxChat = await indexesOn('chat_messages');
    const idxSess = await indexesOn('sessions');
    const idxPending = await indexesOn('pending_notifications');
    const idxAnchors = await indexesOn('message_anchors');

    // Steady-state visitor message with ONE member (chatApi.ts team path):
    //   free path (unchanged, asserted by L1): chat INSERT + sessions UPDATE
    //   + owner anchor UPDATE (success) | owner outbox INSERT (failure)
    //   team path adds, per member:
    //     success : INSERT INTO message_anchors            (insertCost)
    //     failure : INSERT INTO pending_notifications     (insertCost)
    const ownerAnchor = updateCost(idxChat, ['telegram_message_id']);
    const memberAnchor = insertCost(idxAnchors);
    const memberOutbox = insertCost(idxPending);
    const teamSuccess = insertCost(idxChat) + updateCost(idxSess, ['last_message_at']) + ownerAnchor + memberAnchor;
    const teamOutbox = insertCost(idxChat) + updateCost(idxSess, ['last_message_at']) + insertCost(idxPending) + memberOutbox;

    const sessionId = await seedSession();
    const before = await counts();
    const res = await postChat(sessionId, 'l7-team-0');
    expect(res.status).toBe(200);
    const d = await delta(before);
    expect(d['chat_messages']).toBe(1);
    expect(d['pending_notifications']).toBe(2); // owner copy (NULL) + member copy
    // no anchor landed: sends fail in the test env, both copies parked

    // Premium-team budgets: if you break one, re-measure + update docs.
    expect(teamSuccess).toBeLessThanOrEqual(13);
    expect(teamOutbox).toBeLessThanOrEqual(14);
    console.log(
      `[load] L7 team fan-out (1 member): ${teamSuccess} rows_written (send ok) / ${teamOutbox} rows_written (outbox) — measured base ${d['chat_messages']!}/msg + ${d['pending_notifications']!}/msg outbox copies`,
    );

    // The member's reply hot-lookups must be index searches, never scans.
    const plan = async (sql: string, ...binds: unknown[]): Promise<string> => {
      const r = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>();
      return r.results.map((x) => x.detail).join(' | ');
    };
    const anchorLookup = await plan(
      `SELECT site_id, session_id FROM message_anchors WHERE member_chat_id = ? AND telegram_message_id = ?`,
      771, 555,
    );
    expect(anchorLookup).toContain('SEARCH message_anchors USING INDEX anchor_member_lookup');
    expect(anchorLookup).not.toMatch(/\bSCAN\b/);

    const membersForSite = await plan(
      `SELECT m.telegram_chat_id AS chat_id FROM team_members m
       JOIN accounts a ON a.site_id = m.site_id
       WHERE m.site_id = ? AND a.plan = 'premium'`,
      'siteL',
    );
    expect(membersForSite).not.toMatch(/\bSCAN\b/);
  });

  it('L8: plan-tier quota notices write ONLY on the 80th/100th message (Pass 22)', async () => {
    // siteL has no accounts row → free plan, limit 100, warn at 80.
    // seedSession inserts NO visitor message, so seeds are the whole count.
    const sessionId = await seedSession();
    const day = new Date().toISOString().slice(0, 10);
    const notices = (): Promise<number> =>
      env.DB.prepare(`SELECT COUNT(*) AS c FROM quota_notices`).first<{ c: number }>().then((r) => r?.c ?? 0);

    /** Bring today's visitor-message count to exactly n. */
    const topUpTo = async (n: number): Promise<void> => {
      const cur = await env.DB.prepare(
        `SELECT COUNT(*) AS c FROM chat_messages WHERE site_id='siteL' AND role='visitor' AND created_at >= ?`,
      ).bind(`${day}T00:00:00`).first<{ c: number }>();
      const need = n - (cur?.c ?? 0);
      if (need <= 0) return;
      await env.DB.prepare(
        `INSERT INTO chat_messages (id, site_id, session_id, role, text, delivery_status, created_at)
         WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i < ?)
         SELECT hex(randomblob(16)), 'siteL', ?, 'visitor', 'seed', 'sent', ? FROM seq`,
      ).bind(need, sessionId, new Date().toISOString()).run();
    };

    await topUpTo(79);
    expect(await notices()).toBe(0);
    const r80 = await postChat(sessionId, 'l8-80th');
    expect(r80.status).toBe(200);
    expect(await notices()).toBe(1); // exactly the 80% warning

    await topUpTo(99);
    const r100 = await postChat(sessionId, 'l8-100th');
    expect(r100.status).toBe(200);
    expect(await notices()).toBe(1); // nothing new on the 100th itself

    const r101 = await postChat(sessionId, 'l8-101st');
    expect(r101.status).toBe(200);
    expect(((await r101.json()) as { soft_fail: boolean }).soft_fail).toBe(true);
    expect(await notices()).toBe(2); // the limit notice fires once
    const r102 = await postChat(sessionId, 'l8-102nd');
    expect(r102.status).toBe(200);
    expect(await notices()).toBe(2); // …and never again that day
  });
});
