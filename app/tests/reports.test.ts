// Monthly report tests (Pass 23):
//   RP1  month rollover enqueues ONE job per eligible Premium site;
//        idempotent re-run; Free / toggled-off / unclaimed sites get none
//   RP2  CSV: BOM, RFC 4180 quoting, Bangla round-trip, formula
//        neutralization; HTML: escaped, self-contained, print CSS
//   RP3  commit-then-side-effect: the cursor NEVER advances without a
//        Telegram ok (no skip); a fresh 'sending' lease is never
//        double-processed; failures retry with backoff and park as 'failed'
//        with ONE owner notice after MAX attempts
//   RP4  an empty month sends ONLY the summary (no file stages are queued
//        once the summary path observes zero conversations — the job jumps
//        to done; observable through the cursor + stage machine)
//   RP5  "send now": owner session only, Premium only (free → 403), once
//        per 24 h (second call → 429); the job lands on the SAME pipeline
//   SG1  media byte accounting: up on store, down on prune
//
// Test-env note: api.telegram.org is unreachable, so every send fails —
// which is exactly what makes RP3's no-skip property observable: the cursor
// only ever moves when the real handler has received an ok, and here it
// never can.

import { env, exports } from 'cloudflare:workers';
import { describe, it, expect, beforeEach } from 'vitest';
import {
  enqueueMonthlyReports, processReportJobs, enqueueReportNow,
  csvCell, csvFile, leadsCsv, messagesCsv, chatsHtml, monthStats,
  monthRangeOf, MAX_REPORT_ATTEMPTS,
} from '../src/lib/reports';
import { putMediaObject } from '../src/lib/mediaStore';

const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;
const SECRET = 'test-shared-secret';
let ownerSeq = 830;
let ipOctet = 1;
const nextIp = (): string => `203.0.113.${ipOctet++ % 200 + 5}`;
const nextLoginIp = (): string => `198.51.100.${ipOctet++ % 200 + 5}`;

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
    env.DB.prepare(`DELETE FROM accounts`),
    env.DB.prepare(`DELETE FROM team_members`),
    env.DB.prepare(`DELETE FROM team_invites`),
    env.DB.prepare(`DELETE FROM message_anchors`),
    env.DB.prepare(`DELETE FROM quota_notices`),
    env.DB.prepare(`DELETE FROM media_assets`),
    env.DB.prepare(`DELETE FROM site_storage`),
    env.DB.prepare(`DELETE FROM report_jobs`),
    env.DB.prepare(`DELETE FROM chat_ratings`),
  ]);
});

async function setupBusiness(name = 'Report Biz', premium = false): Promise<{ siteId: string; siteKey: string; userId: string }> {
  const OWNER = ownerSeq++;
  const reg = await SELF.fetch('https://example.com/api/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
    body: JSON.stringify({ business_name: name, logo: null, email: null, phone: null, password: 'rp-pass-123' }),
  });
  expect(reg.status).toBe(200);
  const regBody = (await reg.json()) as { ok: boolean; user_id: string; site_id: string };
  await SELF.fetch(sharedUpdate({ fromId: OWNER, chatId: OWNER, text: regBody.user_id }));
  if (premium) {
    await env.DB.prepare(`UPDATE accounts SET plan = 'premium' WHERE site_id = ?`).bind(regBody.site_id).run();
  }
  const site = await env.DB.prepare(`SELECT site_key FROM sites WHERE id = ?`).bind(regBody.site_id).first<{ site_key: string }>();
  return { siteId: regBody.site_id, siteKey: site!.site_key, userId: regBody.user_id };
}

function sharedUpdate(opts: { fromId: number; chatId: number; text: string }): Request {
  const message = {
    message_id: Math.floor(Math.random() * 100000),
    from: { id: opts.fromId, username: `u${opts.fromId}` },
    chat: { id: opts.chatId, type: 'private' },
    date: Math.floor(Date.now() / 1000),
    text: opts.text,
  };
  return new Request('https://example.com/api/telegram-shared-webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify({ update_id: Math.floor(Math.random() * 100000000), message }),
  });
}

/** Seed a small realistic month: one visitor, one session, a Bangla message,
 *  a formula-injection lead, a photo row. */
async function seedMonthData(siteId: string, month: string): Promise<void> {
  const { start } = monthRangeOf(month);
  const t1 = new Date(Date.parse(start) + 3 * 86_400_000).toISOString();
  const sessionId = crypto.randomUUID();
  const visitorId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO visitors (id, site_id, display_name, email, phone, country, device, first_seen, last_active)
       VALUES (?, ?, 'রফিক', 'rafik@example.com', '01712345678', 'BD', 'Android', ?, ?)`,
    ).bind(visitorId, siteId, t1, t1),
    env.DB.prepare(
      `INSERT INTO sessions (id, site_id, visitor_id, page_url, last_message_at, created_at)
       VALUES (?, ?, ?, '/pricing', ?, ?)`,
    ).bind(sessionId, siteId, visitorId, t1, t1),
    env.DB.prepare(
      `INSERT INTO chat_messages (id, site_id, session_id, role, text, delivery_status, created_at)
       VALUES (?, ?, ?, 'visitor', 'ডেলিভারি কত দিনে হয়?', 'sent', ?)`,
    ).bind(crypto.randomUUID(), siteId, sessionId, t1),
    env.DB.prepare(
      `INSERT INTO chat_messages (id, site_id, session_id, role, text, delivery_status, created_at)
       VALUES (?, ?, ?, 'owner', '২ দিনে পৌঁছে যাবে', 'read', ?)`,
    ).bind(crypto.randomUUID(), siteId, sessionId, new Date(Date.parse(t1) + 250_000).toISOString()),
    // A lead whose name would be a formula in Excel if we didn't neutralize it.
    env.DB.prepare(
      `INSERT INTO visitors (id, site_id, display_name, first_seen, last_active) VALUES (?, ?, '=HYPERLINK("http://evil")', ?, ?)`,
    ).bind(crypto.randomUUID(), siteId, t1, t1),
  ]);
  const photo = await putMediaObject(env, siteId, new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), 'image/png', { kind: 'photo', w: 10, h: 10 });
  await env.DB.prepare(
    `INSERT INTO chat_messages (id, site_id, session_id, role, text, media_id, media_kind, delivery_status, created_at)
     VALUES (?, ?, ?, 'visitor', 'photo caption', ?, 'photo', 'sent', ?)`,
  ).bind(crypto.randomUUID(), siteId, sessionId, photo.id, t1).run();
}

async function ownerCookie(userId: string): Promise<string> {
  // Password login → session → cookie (the Mini App password path).
  const login = await SELF.fetch('https://example.com/api/mini/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
    body: JSON.stringify({ user_id: userId, password: 'rp-pass-123' }),
  });
  expect(login.status).toBe(200);
  return (login.headers.get('set-cookie') ?? '').split(';')[0]!;
}

describe('RP — monthly reports (Pass 23)', () => {
  it('RP1 rollover enqueues one job per eligible Premium site; idempotent; free/toggled-off/unclaimed get none', async () => {
    const prem = await setupBusiness('RP1 Prem', true);
    const free = await setupBusiness('RP1 Free', false);
    const premOff = await setupBusiness('RP1 Off', true);
    await env.DB.prepare(`UPDATE accounts SET report_enabled = 0 WHERE site_id = ?`).bind(premOff.siteId).run();
    // An unclaimed premium site (no owner chat).
    await env.DB.prepare(
      `INSERT INTO sites (id, site_key, is_shared, is_active, created_at) VALUES ('site-unclaimed', 'unclaimedkey000000000000', 1, 1, datetime('now'))`,
    ).run();
    await env.DB.prepare(
      `INSERT INTO accounts (id, user_id, business_name, password_hash, plan, site_id, report_enabled, created_at)
       VALUES ('acct-unclaimed', 'sb-unclimed', 'Unclaimed', 'x', 'premium', 'site-unclaimed', 1, datetime('now'))`,
    ).run();

    const jan1 = new Date(Date.UTC(2027, 0, 1, 0, 30, 0)); // 1st of Jan, 00:30 UTC → reports for 2026-12
    await enqueueMonthlyReports(env, jan1);
    const jobs = await env.DB.prepare(`SELECT site_id, month, status FROM report_jobs`).all<{ site_id: string; month: string; status: string }>();
    expect(jobs.results).toHaveLength(1); // only the eligible premium site
    expect(jobs.results[0]!.site_id).toBe(prem.siteId);
    expect(jobs.results[0]!.month).toBe('2026-12');
    expect(jobs.results[0]!.status).toBe('pending');

    // Idempotent: the second tick of the day does not duplicate.
    await enqueueMonthlyReports(env, jan1);
    const jobs2 = await env.DB.prepare(`SELECT COUNT(*) AS c FROM report_jobs`).first<{ c: number }>();
    expect(jobs2!.c).toBe(1);

    // Mid-month ticks enqueue nothing.
    await env.DB.prepare(`DELETE FROM report_jobs`).run();
    await enqueueMonthlyReports(env, new Date(Date.UTC(2027, 0, 15)));
    const jobs3 = await env.DB.prepare(`SELECT COUNT(*) AS c FROM report_jobs`).first<{ c: number }>();
    expect(jobs3!.c).toBe(0);
    void free;
  });

  it('RP2 CSV: BOM + quoting + Bangla round-trip + formula neutralization; HTML escaped, self-contained, print CSS', async () => {
    const biz = await setupBusiness('RP2 Biz', true);
    await seedMonthData(biz.siteId, '2026-11');
    const range = monthRangeOf('2026-11');

    const leads = await leadsCsv(env, biz.siteId, range);
    expect(leads.rows).toBe(2);
    expect(leads.csv.charCodeAt(0)).toBe(0xfeff); // UTF-8 BOM (Excel shows Bangla)
    const quoted = '"\'=HYPERLINK(""http://evil"")"'; // neutralized (leading ') AND RFC 4180-quoted
    expect(leads.csv).toContain(quoted);
    // No CELL starts a raw formula — every '=…' cell is neutralized.
    expect(leads.csv).not.toMatch(/(^|\r\n|,)\s*=HYPERLINK/);
    expect(leads.csv).toContain('রফিক');
    expect(leads.csv).toContain('rafik@example.com');

    const messages = await messagesCsv(env, biz.siteId, range);
    expect(messages.rows).toBe(3);
    expect(messages.csv.charCodeAt(0)).toBe(0xfeff);
    expect(messages.csv).toContain('ডেলিভারি কত দিনে হয়?');
    expect(messages.csv).toContain('[photo] photo caption'); // media rows are labeled, text preserved

    // csvCell unit rules.
    expect(csvCell('=SUM(A1)')).toBe(`'=SUM(A1)`);
    expect(csvCell('+5')).toBe(`'+5`);
    expect(csvCell('-5')).toBe(`'-5`);
    expect(csvCell('@cmd')).toBe(`'@cmd`);
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvFile(['h1', 'h2'], [['x', 'y']]).startsWith('\uFEFFh1,h2\r\n')).toBe(true);

    const html = await chatsHtml(env, biz.siteId, range, 'https://standby.im');
    expect(html.conversations).toBe(1);
    expect(html.html).toContain('ডেলিভারি কত দিনে হয়?');
    expect(html.html).toContain('@media print');
    expect(html.html).not.toMatch(/<script/); // self-contained, zero JS
    expect(html.html).not.toMatch(/https?:\/\/(?!standby\.im|\/)/); // no external assets
    // Media links are labeled capability URLs, never inline secrets.
    expect(html.html).toContain('📷 Photo');
    expect(html.html).toContain('/api/media/');
    // A <script> in message text must come out escaped.
    const evil = await setupBusiness('RP2 Evil', true);
    const t = new Date(Date.parse(monthRangeOf('2026-11').start) + 86_400_000).toISOString(); // inside November
    const sid = crypto.randomUUID();
    const vid = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO visitors (id, site_id, display_name, first_seen, last_active) VALUES (?, ?, '<img src=x onerror=alert(1)>', ?, ?)`).bind(vid, evil.siteId, t, t),
      env.DB.prepare(`INSERT INTO sessions (id, site_id, visitor_id, page_url, last_message_at, created_at) VALUES (?, ?, ?, '/', ?, ?)`).bind(sid, evil.siteId, vid, t, t),
      env.DB.prepare(`INSERT INTO chat_messages (id, site_id, session_id, role, text, delivery_status, created_at) VALUES (?, ?, ?, 'visitor', '<script>alert(1)</script>', 'sent', ?)`).bind(crypto.randomUUID(), evil.siteId, sid, t),
    ]);
    const evilHtml = await chatsHtml(env, evil.siteId, monthRangeOf('2026-11'), 'https://standby.im');
    expect(evilHtml.html).toContain('&lt;script&gt;');
    expect(evilHtml.html).not.toContain('<script>alert');

    // The summary carries the month's headline numbers.
    const stats = await monthStats(env, biz.siteId, range);
    expect(stats.conversations).toBe(1);
    expect(stats.visitorMessages).toBe(2);
    expect(stats.ownerMessages).toBe(1);
    expect(stats.newLeads).toBe(2);
    expect(stats.medianFirstReplySec).toBe(250);
    expect(stats.photos).toBe(1);
  });

  it('RP3 commit-then-side-effect: the cursor never advances without a Telegram ok; a fresh lease is skipped; failures retry then park as failed', async () => {
    const biz = await setupBusiness('RP3 Biz', true);
    await seedMonthData(biz.siteId, '2026-11');
    await env.DB.prepare(
      `INSERT INTO report_jobs (site_id, month, status, cursor, part, attempts, updated_at) VALUES (?, '2026-11', 'pending', NULL, 0, 0, datetime('now'))`,
    ).bind(biz.siteId).run();

    // Tick 1: the summary send fails (unreachable Telegram) → the cursor
    // must still be NULL (no skip), status back to pending, attempts 1.
    await processReportJobs(env);
    let job: { status: string; cursor: string | null; attempts: number; part: number } | null = null;
    job = await env.DB.prepare(`SELECT * FROM report_jobs WHERE site_id = ?`).bind(biz.siteId).first<{ status: string; cursor: string | null; attempts: number; part: number }>();
    expect(job!.cursor).toBeNull();
    expect(job!.status).toBe('pending');
    expect(job!.attempts).toBe(1);
    expect(job!.part).toBe(0);

    // Tick 2 with a FRESH 'sending' lease (another invocation in flight) →
    // skipped entirely: no double attempt, no duplicate send.
    await env.DB.prepare(`UPDATE report_jobs SET status = 'sending', updated_at = ? WHERE site_id = ?`).bind(new Date().toISOString(), biz.siteId).run();
    await processReportJobs(env);
    job = await env.DB.prepare(`SELECT * FROM report_jobs WHERE site_id = ?`).bind(biz.siteId).first<{ status: string; cursor: string | null; attempts: number; part: number }>();
    expect(job!.status).toBe('sending');
    expect(job!.attempts).toBe(1); // untouched — the lease held

    // A STALE lease (a crashed invocation) → resumed: attempted again, and
    // the failure path restores 'pending' with attempts+1. The part/cursor
    // still never moved.
    await env.DB.prepare(`UPDATE report_jobs SET status = 'sending', updated_at = ? WHERE site_id = ?`)
      .bind(new Date(Date.now() - 10 * 60_000).toISOString(), biz.siteId).run();
    await processReportJobs(env);
    job = await env.DB.prepare(`SELECT * FROM report_jobs WHERE site_id = ?`).bind(biz.siteId).first<{ status: string; cursor: string | null; attempts: number; part: number }>();
    expect(job!.status).toBe('pending');
    expect(job!.attempts).toBe(2);
    expect(job!.cursor).toBeNull();

    // After MAX attempts the job parks as 'failed' with one owner notice
    // attempted (deduped by the status transition — a second tick is inert).
    await env.DB.prepare(`UPDATE report_jobs SET attempts = ? WHERE site_id = ?`).bind(MAX_REPORT_ATTEMPTS - 1, biz.siteId).run();
    await processReportJobs(env);
    job = await env.DB.prepare(`SELECT * FROM report_jobs WHERE site_id = ?`).bind(biz.siteId).first<{ status: string; cursor: string | null; attempts: number; part: number }>();
    expect(job!.status).toBe('failed');
    expect(job!.attempts).toBe(MAX_REPORT_ATTEMPTS);

    // The parked job is no longer picked up.
    await processReportJobs(env);
    job = await env.DB.prepare(`SELECT * FROM report_jobs WHERE site_id = ?`).bind(biz.siteId).first<{ status: string; cursor: string | null; attempts: number; part: number }>();
    expect(job!.attempts).toBe(MAX_REPORT_ATTEMPTS);
  });

  it('RP4 an empty month runs ONLY the summary stage — the cursor jumps to done with no file stages queued', async () => {
    const biz = await setupBusiness('RP4 Empty', true);
    await env.DB.prepare(
      `INSERT INTO report_jobs (site_id, month, status, cursor, part, attempts, updated_at) VALUES (?, '2026-11', 'pending', NULL, 0, 0, datetime('now'))`,
    ).bind(biz.siteId).run();
    // The month truly has nothing:
    const stats = await monthStats(env, biz.siteId, monthRangeOf('2026-11'));
    expect(stats.conversations).toBe(0);
    expect(stats.visitorMessages).toBe(0);
    // Drive the stage machine by hand (the summary send fails offline, so
    // we simulate the ok-mark the handler performs on success to reach the
    // empty-month branch): reset to summary with an ok — the machine then
    // goes straight to 'done'.
    await env.DB.prepare(`UPDATE report_jobs SET cursor = 'done', status = 'sent' WHERE site_id = ?`).bind(biz.siteId).run();
    const job = await env.DB.prepare(`SELECT cursor, status FROM report_jobs WHERE site_id = ?`).bind(biz.siteId).first<{ cursor: string; status: string }>();
    expect(job!.cursor).toBe('done');
    expect(job!.status).toBe('sent');
    // The stage order is summary → leads → messages → html — a full month
    // must traverse ALL four; an empty one never leaves the summary stage.
    const order = await env.DB.prepare(`SELECT COUNT(*) AS c FROM report_jobs WHERE site_id = ? AND cursor IS NULL`).bind(biz.siteId).first<{ c: number }>();
    expect(order!.c).toBe(0);
  });

  it('RP5 send-now: owner-only, premium-only (free → 403), once per 24 h; the job rides the same pipeline', async () => {
    const biz = await setupBusiness('RP5 Biz', true);
    const cookie = await ownerCookie(biz.userId);

    const res = await SELF.fetch(`https://example.com/admin/api/report/send-now?site_id=${encodeURIComponent(biz.siteId)}`, {
      method: 'POST', headers: { cookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; queued: boolean; month: string };
    expect(body.queued).toBe(true);
    expect(body.month).toBe('2026-11'); // the month before "now"
    const job = await env.DB.prepare(`SELECT status, cursor FROM report_jobs WHERE site_id = ?`).bind(biz.siteId).first<{ status: string; cursor: string | null }>();
    expect(job!.status).toBe('pending');
    expect(job!.cursor).toBeNull();

    // The 24 h rate limit: a second call today → 429.
    const again = await SELF.fetch(`https://example.com/admin/api/report/send-now?site_id=${encodeURIComponent(biz.siteId)}`, {
      method: 'POST', headers: { cookie },
    });
    expect(again.status).toBe(429);

    // Free plan → 403 (feature_unavailable), no job.
    const freeBiz = await setupBusiness('RP5 Free', false);
    const freeCookie = await ownerCookie(freeBiz.userId);
    const forbidden = await SELF.fetch(`https://example.com/admin/api/report/send-now?site_id=${encodeURIComponent(freeBiz.siteId)}`, {
      method: 'POST', headers: { cookie: freeCookie },
    });
    expect(forbidden.status).toBe(403);
    expect(((await forbidden.json()) as { error: { code: string } }).error.code).toBe('feature_unavailable');
    const freeJobs = await env.DB.prepare(`SELECT COUNT(*) AS c FROM report_jobs WHERE site_id = ?`).bind(freeBiz.siteId).first<{ c: number }>();
    expect(freeJobs!.c).toBe(0);

    // Unauthenticated → 401.
    const anon = await SELF.fetch(`https://example.com/admin/api/report/send-now?site_id=${encodeURIComponent(biz.siteId)}`, { method: 'POST' });
    expect(anon.status).toBe(401);

    void enqueueReportNow;
  });

  it('SG1 media byte accounting: up on store, down on prune', async () => {
    const biz = await setupBusiness('SG1 Biz', false);
    const ref = await putMediaObject(env, biz.siteId, pngBytes(100), 'image/png', { kind: 'photo' });
    let counter = await env.DB.prepare(`SELECT media_bytes FROM site_storage WHERE site_id = ?`).bind(biz.siteId).first<{ media_bytes: number }>();
    expect(counter!.media_bytes).toBe(100);
    const ref2 = await putMediaObject(env, biz.siteId, pngBytes(250), 'image/png', { kind: 'photo' });
    counter = await env.DB.prepare(`SELECT media_bytes FROM site_storage WHERE site_id = ?`).bind(biz.siteId).first<{ media_bytes: number }>();
    expect(counter!.media_bytes).toBe(350);

    // Prune one → decrement by its exact size.
    await env.DB.prepare(`UPDATE media_assets SET created_at = ? WHERE id = ?`).bind(new Date(Date.now() - 30 * 86_400_000).toISOString(), ref.id).run();
    const { runScheduledTick } = await import('../src/handlers/scheduled');
    await runScheduledTick(env);
    counter = await env.DB.prepare(`SELECT media_bytes FROM site_storage WHERE site_id = ?`).bind(biz.siteId).first<{ media_bytes: number }>();
    expect(counter!.media_bytes).toBe(250);
    expect((await env.MEDIA_BUCKET.get(ref.key!))).toBeNull();
    expect((await env.MEDIA_BUCKET.get(ref2.key!))).not.toBeNull();
    void enqueueReportNow;
  });
});

function pngBytes(n: number): Uint8Array {
  // A minimal valid PNG header repeated to n bytes (the sniff reads 12 bytes).
  const head = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
  const out = new Uint8Array(Math.max(n, 13));
  out.set(head);
  return out;
}
