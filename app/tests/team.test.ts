// Team answering tests (Pass 5) — premium: one business, multiple operators.
//   TM1  premium invite created via owner API → join by /start code binds member
//   TM2  free plan: invite creation → 403; no member bindable
//   TM3  unknown / expired invite → refused, nothing bound
//   TM4  invite is single-use: second join refused
//   TM5  member cap: owner + 9 members, the 10th join refused
//   TM6  fan-out: visitor message on a premium team site → owner AND member
//        get a notification copy (outbox rows in the test env; anchors absent)
//   TM7  member reply under their own anchor → routes to the exact visitor,
//        via_member recorded; another member's anchor is invisible
//   TM8  removed member: fan-out stops and their reply is ignored
//   TM9  downgrade: fan-out stops; member reply ignored (plan re-check)
//   TM10 owner clicking their own invite → refused politely
//   TM11 team API is owner-scoped: cross-owner 404s everywhere
//   TM12 drain reconciliation for member copies: anchor-present → cleared
//        without sending; still-member → attempted (attempts+1, retained)
//   TM13 free-plan single-user invariant intact: a member is NOT an owner
//        (their chat never claims sites; non-member strangers stay silent)
//
// Test-env note: api.telegram.org is unreachable, so every send fails and
// fan-outs land in the outbox — exactly the reconciliation path TM12 drains.

import { env, exports } from 'cloudflare:workers';
import { describe, it, expect, beforeEach } from 'vitest';
import { runScheduledTick } from '../src/handlers/scheduled';
import { sessionToken } from '../src/lib/visitorSession';

const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;
const SECRET = 'test-shared-secret';

const OWNER = 500; // owner telegram user + chat
const MEMBER = 600; // team member telegram user + chat
const MEMBER2 = 601;
const STRANGER = 700;

let nextUpdateId = 800;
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
  ]);
});

/** Register a business, then bind the OWNER via the bot (hosted flow). */
async function setupBusiness(opts: { plan?: 'free' | 'premium'; name?: string }): Promise<{
  userId: string; siteId: string; siteKey: string; cookie: string;
}> {
  const regIp = nextIp();
  const reg = await SELF.fetch('https://example.com/api/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': regIp },
    body: JSON.stringify({
      business_name: opts.name ?? 'Team Biz',
      logo: null, email: null, phone: null,
      password: 'team-pass-123',
    }),
  });
  expect(reg.status).toBe(200);
  const regBody = (await reg.json()) as { ok: boolean; user_id: string; site_id: string; site_key: string };
  expect(regBody.ok).toBe(true);
  if (opts.plan === 'premium') {
    await env.DB.prepare(`UPDATE accounts SET plan = 'premium' WHERE user_id = ?`).bind(regBody.user_id).run();
  }
  // bind the owner chat
  await SELF.fetch(sharedUpdate({ fromId: OWNER, chatId: OWNER, text: regBody.user_id }));
  // Mini App login → owner session cookie
  const login = await SELF.fetch('https://example.com/api/mini/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
    body: JSON.stringify({ user_id: regBody.user_id, password: 'team-pass-123' }),
  });
  expect(login.status).toBe(200);
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
  return { userId: regBody.user_id, siteId: regBody.site_id, siteKey: regBody.site_key, cookie };
}

async function createInvite(cookie: string, siteId: string): Promise<{ code: string }> {
  const res = await SELF.fetch(`https://example.com/admin/api/team/invite?site_id=${siteId}`, {
    method: 'POST',
    headers: { cookie },
  });
  expect(res.status).toBe(200);
  const b = (await res.json()) as { ok: boolean; code: string };
  expect(b.ok).toBe(true);
  return { code: b.code };
}

function sharedUpdate(opts: { fromId: number; chatId: number; text: string; replyTo?: number }): Request {
  const message: Record<string, unknown> = {
    message_id: Math.floor(Math.random() * 100000),
    from: { id: opts.fromId, username: `u${opts.fromId}` },
    chat: { id: opts.chatId, type: 'private' },
    date: Math.floor(Date.now() / 1000),
    text: opts.text,
  };
  if (opts.replyTo) message.reply_to_message = { message_id: opts.replyTo };
  return new Request('https://example.com/api/telegram-shared-webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify({ update_id: nextUpdateId++, message }),
  });
}

/** A visitor message row with a KNOWN owner anchor + a member anchor seeded
 *  directly (the only way in tests — real anchors need live Telegram). */
async function seedVisitorMessage(siteId: string, anchor: number, memberChatId: number, memberAnchor: number): Promise<string> {
  const sessionId = crypto.randomUUID();
  const visitorId = crypto.randomUUID();
  const msgId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO visitors (id, site_id, display_name, first_seen, last_active) VALUES (?, ?, 'Karim', ?, ?)`)
      .bind(visitorId, siteId, new Date().toISOString(), new Date().toISOString()),
    env.DB.prepare(`INSERT INTO sessions (id, site_id, visitor_id, page_url) VALUES (?, ?, ?, '/x')`)
      .bind(sessionId, siteId, visitorId),
    env.DB.prepare(
      `INSERT INTO chat_messages (id, site_id, session_id, role, text, telegram_message_id, delivery_status, created_at)
       VALUES (?, ?, ?, 'visitor', 'need help', ?, 'sent', ?)`,
    ).bind(msgId, siteId, sessionId, anchor, new Date().toISOString()),
    env.DB.prepare(
      `INSERT INTO message_anchors (chat_message_id, site_id, session_id, member_chat_id, telegram_message_id)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(msgId, siteId, sessionId, memberChatId, memberAnchor),
  ]);
  return sessionId;
}

describe('Pass 5 — team answering (premium)', () => {
  it('TM1: premium invite → /start <code> joins the team (member + identity bound, invite consumed)', async () => {
    const biz = await setupBusiness({ plan: 'premium' });
    const { code } = await createInvite(biz.cookie, biz.siteId);
    expect(code).toMatch(/^tm-[a-hj-km-np-z2-9]{9}$/);

    const res = await SELF.fetch(sharedUpdate({ fromId: MEMBER, chatId: MEMBER, text: `/start ${code}` }));
    expect(res.status).toBe(200);

    const member = await env.DB.prepare(`SELECT * FROM team_members WHERE site_id = ?`).bind(biz.siteId).first<any>();
    expect(member?.telegram_user_id).toBe(MEMBER);
    expect(member?.telegram_chat_id).toBe(MEMBER);
    expect(member?.display_name).toBe(`u${MEMBER}`);
    const identity = await env.DB.prepare(`SELECT handle FROM admin_users WHERE telegram_user_id = ?`).bind(MEMBER).first<any>();
    expect(identity?.handle).toBe(`u${MEMBER}`);
    const invite = await env.DB.prepare(`SELECT used_at FROM team_invites WHERE site_id = ?`).bind(biz.siteId).first<any>();
    expect(invite?.used_at).not.toBeNull(); // consumed
    // the owner binding is untouched — member ≠ owner
    const site = await env.DB.prepare(`SELECT owner_chat_id FROM sites WHERE id = ?`).bind(biz.siteId).first<any>();
    expect(site?.owner_chat_id).toBe(OWNER);
  });

  it('TM2: free plan — invite creation is 403 and no member can bind', async () => {
    const biz = await setupBusiness({ plan: 'free' });
    const res = await SELF.fetch(`https://example.com/admin/api/team/invite?site_id=${biz.siteId}`, {
      method: 'POST',
      headers: { cookie: biz.cookie },
    });
    expect(res.status).toBe(403);
    const b = (await res.json()) as { error: { code: string } };
    expect(b.error.code).toBe('quota_exceeded');
    const invite = await env.DB.prepare(`SELECT COUNT(*) AS c FROM team_invites WHERE site_id = ?`).bind(biz.siteId).first<any>();
    expect(invite?.c).toBe(0);
  });

  it('TM3: unknown and expired invites are refused; nothing is bound', async () => {
    const biz = await setupBusiness({ plan: 'premium' });
    // unknown code
    await SELF.fetch(sharedUpdate({ fromId: MEMBER, chatId: MEMBER, text: '/start tm-aaaaaaaaa' }));
    // expired code (seeded directly)
    await env.DB.prepare(
      `INSERT INTO team_invites (site_id, code, created_at, expires_at) VALUES (?, 'tm-bbbbbbbbb', ?, ?)`,
    )
      .bind(biz.siteId, new Date(Date.now() - 48 * 3600 * 1000).toISOString(), new Date(Date.now() - 24 * 3600 * 1000).toISOString())
      .run();
    await SELF.fetch(sharedUpdate({ fromId: MEMBER, chatId: MEMBER, text: 'tm-bbbbbbbbb' }));
    const members = await env.DB.prepare(`SELECT COUNT(*) AS c FROM team_members`).first<{ c: number }>();
    expect(members?.c).toBe(0);
  });

  it('TM4: an invite is single-use — the second join is refused', async () => {
    const biz = await setupBusiness({ plan: 'premium' });
    const { code } = await createInvite(biz.cookie, biz.siteId);
    await SELF.fetch(sharedUpdate({ fromId: MEMBER, chatId: MEMBER, text: `/start ${code}` }));
    await SELF.fetch(sharedUpdate({ fromId: MEMBER2, chatId: MEMBER2, text: `/start ${code}` }));
    const members = await env.DB.prepare(`SELECT telegram_user_id FROM team_members ORDER BY telegram_user_id`).all<{ telegram_user_id: number }>();
    expect(members.results.map((m) => m.telegram_user_id)).toEqual([MEMBER]); // only the first
  });

  it('TM5: member cap — at 9 members invite creation is 403; after removal it works again', async () => {
    const biz = await setupBusiness({ plan: 'premium' });
    for (let i = 0; i < 9; i++) {
      await env.DB.prepare(
        `INSERT INTO team_members (id, site_id, telegram_user_id, telegram_chat_id, display_name, joined_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(`m${i}`, biz.siteId, 1000 + i, 1000 + i, `member${i}`, new Date().toISOString()).run();
    }
    // full team: the owner learns WHY at invite-creation time
    const full = await SELF.fetch(`https://example.com/admin/api/team/invite?site_id=${biz.siteId}`, {
      method: 'POST',
      headers: { cookie: biz.cookie },
    });
    expect(full.status).toBe(403);

    // remove one → invite creation succeeds → the join lands
    await env.DB.prepare(`DELETE FROM team_members WHERE id = 'm0'`).run();
    const { code } = await createInvite(biz.cookie, biz.siteId);
    await SELF.fetch(sharedUpdate({ fromId: MEMBER, chatId: MEMBER, text: `/start ${code}` }));
    const count = await env.DB.prepare(`SELECT COUNT(*) AS c FROM team_members WHERE site_id = ?`).bind(biz.siteId).first<{ c: number }>();
    expect(count?.c).toBe(9); // back at the cap: 8 seeded + MEMBER
    expect(await env.DB.prepare(`SELECT COUNT(*) AS c FROM team_members WHERE telegram_user_id = ?`).bind(MEMBER).first<{ c: number }>()).toMatchObject({ c: 1 });
  });

  it('TM6: fan-out — one visitor message → owner copy AND member copy (outbox in test env)', async () => {
    const biz = await setupBusiness({ plan: 'premium' });
    const { code } = await createInvite(biz.cookie, biz.siteId);
    await SELF.fetch(sharedUpdate({ fromId: MEMBER, chatId: MEMBER, text: `/start ${code}` }));

    const res = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ site_key: biz.siteKey, session_id: 'tm6-sess', client_message_id: 'tm6-1', text: 'hello team' }),
    });
    expect(res.status).toBe(200);

    const rows = await env.DB.prepare(
      `SELECT member_chat_id FROM pending_notifications WHERE session_id = 'tm6-sess' ORDER BY member_chat_id`,
    ).all<{ member_chat_id: number | null }>();
    const chats = rows.results.map((r) => r.member_chat_id).sort((a, b) => Number(a) - Number(b));
    expect(chats).toEqual([null, MEMBER]); // owner copy (null) + member copy
    // no anchors — sends failed, so the drain must reconcile later
    const anchors = await env.DB.prepare(`SELECT COUNT(*) AS c FROM message_anchors`).first<{ c: number }>();
    expect(anchors?.c).toBe(0);
  });

  it('TM7: member reply under THEIR anchor routes to the exact visitor; via_member recorded; another member sees nothing', async () => {
    const biz = await setupBusiness({ plan: 'premium' });
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO team_members (id, site_id, telegram_user_id, telegram_chat_id, display_name, joined_at)
         VALUES ('mem1', ?, ?, ?, 'staffone', ?)`,
      ).bind(biz.siteId, MEMBER, MEMBER, new Date().toISOString()),
      env.DB.prepare(
        `INSERT INTO team_members (id, site_id, telegram_user_id, telegram_chat_id, display_name, joined_at)
         VALUES ('mem2', ?, ?, ?, 'stafftwo', ?)`,
      ).bind(biz.siteId, MEMBER2, MEMBER2, new Date().toISOString()),
    ]);
    // anchor 4001 delivered to MEMBER only; anchor 4002 to MEMBER2
    const sess1 = await seedVisitorMessage(biz.siteId, 3001, MEMBER, 4001);
    const sess2 = await seedVisitorMessage(biz.siteId, 3002, MEMBER2, 4002);

    // MEMBER replies under their own anchor → lands on sess1 exactly
    await SELF.fetch(sharedUpdate({ fromId: MEMBER, chatId: MEMBER, text: 'answer one', replyTo: 4001 }));
    const reply1 = await env.DB.prepare(`SELECT * FROM chat_messages WHERE role = 'owner' AND via_member IS NOT NULL`).first<any>();
    expect(reply1?.session_id).toBe(sess1);
    expect(reply1?.via_member).toBe('staffone');
    expect(reply1?.delivery_status).toBe('read');

    // MEMBER replies under MEMBER2's anchor → invisible, never routed
    await SELF.fetch(sharedUpdate({ fromId: MEMBER, chatId: MEMBER, text: 'cross reply', replyTo: 4002 }));
    const cross = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE text = 'cross reply'`).first<{ c: number }>();
    expect(cross?.c).toBe(0);

    // a STRANGER replying under any anchor → silent (not a member anywhere)
    await SELF.fetch(sharedUpdate({ fromId: STRANGER, chatId: STRANGER, text: 'intruder', replyTo: 4001 }));
    const intruder = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE text = 'intruder'`).first<{ c: number }>();
    expect(intruder?.c).toBe(0);
    expect(sess1).not.toBe(sess2);
  });

  it('TM8: removed member — fan-out stops and their reply is ignored', async () => {
    const biz = await setupBusiness({ plan: 'premium' });
    await env.DB.prepare(
      `INSERT INTO team_members (id, site_id, telegram_user_id, telegram_chat_id, display_name, joined_at)
       VALUES ('memX', ?, ?, ?, 'gone', ?)`,
    ).bind(biz.siteId, MEMBER, MEMBER, new Date().toISOString()).run();
    const sess = await seedVisitorMessage(biz.siteId, 3003, MEMBER, 4003);

    // remove
    const del = await SELF.fetch(`https://example.com/admin/api/team/memX?site_id=${biz.siteId}`, {
      method: 'DELETE',
      headers: { cookie: biz.cookie },
    });
    expect(del.status).toBe(200);

    // their reply under a (stale) anchor → ignored
    await SELF.fetch(sharedUpdate({ fromId: MEMBER, chatId: MEMBER, text: 'post removal', replyTo: 4003 }));
    const rows = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE text = 'post removal'`).first<{ c: number }>();
    expect(rows?.c).toBe(0);

    // fan-out no longer includes the member (Pass 24: the send resumes the
    // SEEDED session through the signed token — raw ids only birth new ones)
    await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-standby-session': await sessionToken(sess, biz.siteId, env) },
      body: JSON.stringify({ site_key: biz.siteKey, session_id: sess, client_message_id: 'tm8-1', text: 'after removal' }),
    });
    const memberCopies = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM pending_notifications WHERE member_chat_id IS NOT NULL`,
    ).first<{ c: number }>();
    expect(memberCopies?.c).toBe(0); // only the owner copy was queued
  });

  it('TM9: downgrade — fan-out stops; member reply ignored (plan re-checked everywhere)', async () => {
    const biz = await setupBusiness({ plan: 'premium' });
    await env.DB.prepare(
      `INSERT INTO team_members (id, site_id, telegram_user_id, telegram_chat_id, display_name, joined_at)
       VALUES ('memD', ?, ?, ?, 'downgraded', ?)`,
    ).bind(biz.siteId, MEMBER, MEMBER, new Date().toISOString()).run();
    const sess = await seedVisitorMessage(biz.siteId, 3004, MEMBER, 4004);

    await env.DB.prepare(`UPDATE accounts SET plan = 'free' WHERE site_id = ?`).bind(biz.siteId).run();

    await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-standby-session': await sessionToken(sess, biz.siteId, env) },
      body: JSON.stringify({ site_key: biz.siteKey, session_id: sess, client_message_id: 'tm9-1', text: 'after downgrade' }),
    });
    const memberCopies = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM pending_notifications WHERE member_chat_id IS NOT NULL`,
    ).first<{ c: number }>();
    expect(memberCopies?.c).toBe(0);

    await SELF.fetch(sharedUpdate({ fromId: MEMBER, chatId: MEMBER, text: 'stale member', replyTo: 4004 }));
    const rows = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE text = 'stale member'`).first<{ c: number }>();
    expect(rows?.c).toBe(0);
  });

  it('TM10: the owner clicking their own invite → refused politely, nothing bound', async () => {
    const biz = await setupBusiness({ plan: 'premium' });
    const { code } = await createInvite(biz.cookie, biz.siteId);
    await SELF.fetch(sharedUpdate({ fromId: OWNER, chatId: OWNER, text: `/start ${code}` }));
    const members = await env.DB.prepare(`SELECT COUNT(*) AS c FROM team_members WHERE site_id = ?`).bind(biz.siteId).first<{ c: number }>();
    expect(members?.c).toBe(0);
    // invite NOT consumed by the owner attempt — still joinable
    await SELF.fetch(sharedUpdate({ fromId: MEMBER, chatId: MEMBER, text: `/start ${code}` }));
    const joined = await env.DB.prepare(`SELECT COUNT(*) AS c FROM team_members WHERE site_id = ?`).bind(biz.siteId).first<{ c: number }>();
    expect(joined?.c).toBe(1);
  });

  it('TM11: team API is owner-scoped — cross-owner probes 404', async () => {
    const biz = await setupBusiness({ plan: 'premium' });
    // a second business owned by someone else
    const otherReg = await SELF.fetch('https://example.com/api/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ business_name: 'Other Biz', logo: null, email: null, phone: null, password: 'other-pass-1' }),
    });
    const otherBody = (await otherReg.json()) as { user_id: string; site_id: string };
    await SELF.fetch(sharedUpdate({ fromId: STRANGER, chatId: STRANGER, text: otherBody.user_id }));
    const otherLogin = await SELF.fetch('https://example.com/api/mini/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
      body: JSON.stringify({ user_id: otherBody.user_id, password: 'other-pass-1' }),
    });
    const otherCookie = (otherLogin.headers.get('set-cookie') ?? '').split(';')[0]!;

    const H = { cookie: otherCookie };
    expect((await SELF.fetch(`https://example.com/admin/api/team?site_id=${biz.siteId}`, { headers: H })).status).toBe(404);
    expect((await SELF.fetch(`https://example.com/admin/api/team/invite?site_id=${biz.siteId}`, { method: 'POST', headers: H })).status).toBe(404);
    expect((await SELF.fetch(`https://example.com/admin/api/team/someid?site_id=${biz.siteId}`, { method: 'DELETE', headers: H })).status).toBe(404);
    // and the true owner still sees their team
    const mine = await SELF.fetch(`https://example.com/admin/api/team?site_id=${biz.siteId}`, { headers: { cookie: biz.cookie } });
    expect(mine.status).toBe(200);
    const b = (await mine.json()) as { ok: boolean; plan: string; members: unknown[] };
    expect(b.ok).toBe(true);
    expect(b.plan).toBe('premium');
    expect(b.members.length).toBe(0);
  });

  it('TM12: drain reconciliation for member copies — anchor-present cleared without send; live member retried', async () => {
    const biz = await setupBusiness({ plan: 'premium' });
    await env.DB.prepare(
      `INSERT INTO team_members (id, site_id, telegram_user_id, telegram_chat_id, display_name, joined_at)
       VALUES ('memR', ?, ?, ?, 'retry', ?)`,
    ).bind(biz.siteId, MEMBER, MEMBER, new Date().toISOString()).run();

    // two visitor messages, one already anchored inline (race), one not
    const sess = await seedVisitorMessage(biz.siteId, 3005, MEMBER, 4005);
    const msgDone = crypto.randomUUID();
    const msgRetry = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO chat_messages (id, site_id, session_id, role, text, delivery_status, created_at)
         VALUES (?, ?, ?, 'visitor', 'already sent', 'sent', ?)`,
      ).bind(msgDone, biz.siteId, sess, new Date().toISOString()),
      env.DB.prepare(
        `INSERT INTO chat_messages (id, site_id, session_id, role, text, delivery_status, created_at)
         VALUES (?, ?, ?, 'visitor', 'needs retry', 'sent', ?)`,
      ).bind(msgRetry, biz.siteId, sess, new Date().toISOString()),
      // outbox rows ready for the drain (next_attempt_at in the past)
      env.DB.prepare(
        `INSERT INTO pending_notifications (id, site_id, session_id, chat_message_id, attempts, next_attempt_at, member_chat_id, created_at)
         VALUES ('p1', ?, ?, ?, 0, ?, ?, ?)`,
      ).bind(biz.siteId, sess, msgDone, new Date(Date.now() - 3600 * 1000).toISOString(), MEMBER, new Date(Date.now() - 3600 * 1000).toISOString()),
      env.DB.prepare(
        `INSERT INTO pending_notifications (id, site_id, session_id, chat_message_id, attempts, next_attempt_at, member_chat_id, created_at)
         VALUES ('p2', ?, ?, ?, 0, ?, ?, ?)`,
      ).bind(biz.siteId, sess, msgRetry, new Date(Date.now() - 3600 * 1000).toISOString(), MEMBER, new Date(Date.now() - 3600 * 1000).toISOString()),
    ]);
    // the anchor for p1's message (delivered inline)
    await env.DB.prepare(
      `INSERT INTO message_anchors (chat_message_id, site_id, session_id, member_chat_id, telegram_message_id)
       VALUES (?, ?, ?, ?, 5555)`,
    ).bind(msgDone, biz.siteId, sess, MEMBER).run();

    await runScheduledTick(env);

    // p1: anchor present → cleared WITHOUT attempting (attempts stay 0 via DELETE)
    const p1 = await env.DB.prepare(`SELECT * FROM pending_notifications WHERE id = 'p1'`).first<any>();
    expect(p1).toBeNull();
    // p2: still a live member, send fails in test env → attempted + retained
    const p2 = await env.DB.prepare(`SELECT attempts, last_error FROM pending_notifications WHERE id = 'p2'`).first<any>();
    expect(p2?.attempts).toBe(1);
    expect(p2?.last_error).toBeTruthy();

    // member removed while parked → next drain clears the row without sending
    // (rewind the backoff so the row is due again — the first attempt pushed
    // next_attempt_at a minute out)
    await env.DB.prepare(`DELETE FROM team_members WHERE id = 'memR'`).run();
    await env.DB.prepare(`UPDATE pending_notifications SET next_attempt_at = ? WHERE id = 'p2'`)
      .bind(new Date(Date.now() - 1000).toISOString()).run();
    await runScheduledTick(env);
    const p2After = await env.DB.prepare(`SELECT * FROM pending_notifications WHERE id = 'p2'`).first<any>();
    expect(p2After).toBeNull();
  });

  it('TM13: the free single-user invariant — members never become owners; strangers stay silent', async () => {
    const biz = await setupBusiness({ plan: 'free' });
    // a member row seeded directly on a FREE site: fan-out ignores it,
    // and their reply must not route (TM9 proved this) — here we assert the
    // free invariant end-to-end: the site has exactly one bound chat.
    await env.DB.prepare(
      `INSERT INTO team_members (id, site_id, telegram_user_id, telegram_chat_id, display_name, joined_at)
       VALUES ('memF', ?, ?, ?, 'freebie', ?)`,
    ).bind(biz.siteId, MEMBER, MEMBER, new Date().toISOString()).run();
    await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ site_key: biz.siteKey, session_id: 'tm13-sess', client_message_id: 'tm13-1', text: 'free site message' }),
    });
    const memberCopies = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM pending_notifications WHERE member_chat_id IS NOT NULL`,
    ).first<{ c: number }>();
    expect(memberCopies?.c).toBe(0); // free: owner copy only
    const site = await env.DB.prepare(`SELECT owner_chat_id FROM sites WHERE id = ?`).bind(biz.siteId).first<any>();
    expect(site?.owner_chat_id).toBe(OWNER); // exactly one owner chat, unchanged
  });
});
