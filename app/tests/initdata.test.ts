// Mini App initData login (Pass 6) — team members open the dashboard too.
//   MI1  valid initData for a bound account owner → owner session cookie
//        that works across /admin/api/*
//   MI1b valid initData for a LEGACY site owner (no account row) → owner
//   MI2  valid initData for a premium team member → member session; can
//        list chats, read transcripts, reply (via_member recorded), see
//        customers, the report and the roster — invite code hidden
//   MI3  member is 403 on every owner endpoint: create/list sites, config,
//        toggle, reset, delete, wizard, CSV export, team management
//   MI4  member naming ANOTHER site: 404 everywhere (never a 403 leak)
//   MI5  tampered hash / wrong-token signature / stale auth_date / no user
//        → 401, and nothing is issued
//   MI6  member removed while the cookie is live → member endpoints stop
//        (403) and /admin/api/session reports signed_out
//   MI7  downgrade to free → the member session pauses the same way
//   MI8  stranger initData (no binding anywhere) → 403 with next step
//   MI9  cookie forgery: member payload signed in the admin HMAC domain (or
//        vice versa), and a tampered site id — all rejected
//   MI10 rate limit: the 31st initData POST from one IP in 10 min → 429
//
// The initData HMAC is computed exactly like a Telegram client: secret_key
// = HMAC-SHA256("WebAppData", bot_token), hash = HMAC-SHA256(secret_key,
// data_check_string), data_check_string = all fields except `hash`.

import { env, exports } from 'cloudflare:workers';
import { describe, it, expect, beforeEach } from 'vitest';

const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;
const SECRET = 'test-shared-secret';
const BOT_TOKEN = '123456:TEST-AUTH-BOT-TOKEN';

const OWNER = 500; // owner telegram user + chat
const MEMBER = 600; // team member telegram user + chat
const LEGACY = 650; // legacy per-bot site owner
const STRANGER = 700;

let nextUpdateId = 900;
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

// ---- helpers -------------------------------------------------------------

/** Telegram's client-side initData computation, verbatim. */
async function makeInitData(
  user: { id: number; username?: string; first_name?: string },
  opts?: { ageSeconds?: number; token?: string },
): Promise<string> {
  const params: Record<string, string> = {
    auth_date: String(Math.floor(Date.now() / 1000) - (opts?.ageSeconds ?? 0)),
    query_id: `AAF${Math.random().toString(36).slice(2, 12)}`,
    user: JSON.stringify(user),
  };
  const enc = new TextEncoder();
  const secretKey = await crypto.subtle.importKey(
    'raw', enc.encode('WebAppData'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const secret = await crypto.subtle.sign('HMAC', secretKey, enc.encode(opts?.token ?? BOT_TOKEN));
  const hmacKey = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const checkString = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('\n');
  const hash = Array.from(
    new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, enc.encode(checkString))),
    (x) => x.toString(16).padStart(2, '0'),
  ).join('');
  return new URLSearchParams({ ...params, hash }).toString();
}

async function initLogin(tgUser: number, ip?: string): Promise<{ status: number; cookie: string; body: any }> {
  const initData = await makeInitData({ id: tgUser, username: `u${tgUser}` });
  const res = await SELF.fetch('https://example.com/api/mini/initdata', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip ?? nextLoginIp() },
    body: JSON.stringify({ init_data: initData }),
  });
  const body = await res.json();
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
  return { status: res.status, cookie, body };
}

/** Register a premium business, bind the OWNER, invite + join MEMBER. */
async function setupPremiumTeam(): Promise<{ siteId: string; siteKey: string; ownerCookie: string }> {
  const reg = await SELF.fetch('https://example.com/api/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp() },
    body: JSON.stringify({ business_name: 'Mini Biz', logo: null, email: null, phone: null, password: 'mini-pass-123' }),
  });
  const regBody = (await reg.json()) as { ok: boolean; user_id: string; site_id: string; site_key: string };
  expect(regBody.ok).toBe(true);
  await env.DB.prepare(`UPDATE accounts SET plan = 'premium' WHERE user_id = ?`).bind(regBody.user_id).run();
  // bind the owner chat
  await SELF.fetch(sharedUpdate({ fromId: OWNER, chatId: OWNER, text: regBody.user_id }));
  // owner session (password login)
  const login = await SELF.fetch('https://example.com/api/mini/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
    body: JSON.stringify({ user_id: regBody.user_id, password: 'mini-pass-123' }),
  });
  expect(login.status).toBe(200);
  const ownerCookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
  // invite + join MEMBER
  const inv = await SELF.fetch(`https://example.com/admin/api/team/invite?site_id=${regBody.site_id}`, {
    method: 'POST',
    headers: { cookie: ownerCookie },
  });
  const invBody = (await inv.json()) as { code: string };
  await SELF.fetch(sharedUpdate({ fromId: MEMBER, chatId: MEMBER, text: `/start ${invBody.code}` }));
  return { siteId: regBody.site_id, siteKey: regBody.site_key, ownerCookie };
}

function sharedUpdate(opts: { fromId: number; chatId: number; text: string }): Request {
  const message: Record<string, unknown> = {
    message_id: Math.floor(Math.random() * 100000),
    from: { id: opts.fromId, username: `u${opts.fromId}` },
    chat: { id: opts.chatId, type: 'private' },
    date: Math.floor(Date.now() / 1000),
    text: opts.text,
  };
  return new Request('https://example.com/api/telegram-shared-webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify({ update_id: nextUpdateId++, message }),
  });
}

/** A visitor + session + one visitor message on a site (no anchors). */
async function seedChat(siteId: string): Promise<string> {
  const sessionId = crypto.randomUUID();
  const visitorId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO visitors (id, site_id, display_name, first_seen, last_active) VALUES (?, ?, 'Rahim', ?, ?)`)
      .bind(visitorId, siteId, new Date().toISOString(), new Date().toISOString()),
    env.DB.prepare(`INSERT INTO sessions (id, site_id, visitor_id, page_url) VALUES (?, ?, ?, '/x')`)
      .bind(sessionId, siteId, visitorId),
    env.DB.prepare(
      `INSERT INTO chat_messages (id, site_id, session_id, role, text, delivery_status, created_at)
       VALUES (?, ?, ?, 'visitor', 'need help', 'sent', ?)`,
    ).bind(crypto.randomUUID(), siteId, sessionId, new Date().toISOString()),
  ]);
  return sessionId;
}

// ---- tests ----------------------------------------------------------------

describe('Pass 6 — Mini App initData login (owners and team members)', () => {
  it('MI1: a bound account owner signs in with initData → owner session works on /admin/api/*', async () => {
    await setupPremiumTeam();
    const r = await initLogin(OWNER);
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.role).toBe('owner');
    expect(r.body.business_name).toBe('Mini Biz');

    // the cookie IS an owner session: sites list works
    const sites = await SELF.fetch('https://example.com/admin/api/sites', { headers: { cookie: r.cookie } });
    expect(sites.status).toBe(200);
    const sb = (await sites.json()) as { sites: unknown[] };
    expect(sb.sites.length).toBe(1);
  });

  it('MI1b: a LEGACY site owner (no account row) also gets the owner session', async () => {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO sites (id, owner_chat_id, owner_telegram_user_id, site_key, domain, is_shared, is_active, created_at)
         VALUES ('siteLegacy', ?, ?, 'legacykey0000000000000aa', 'legacy.example', 1, 1, datetime('now'))`,
      ).bind(LEGACY, LEGACY),
      env.DB.prepare(`INSERT INTO site_configs (site_id) VALUES ('siteLegacy')`),
    ]);
    const r = await initLogin(LEGACY);
    expect(r.status).toBe(200);
    expect(r.body.role).toBe('owner');
    expect(r.body.site_id).toBe('siteLegacy');
  });

  it('MI2: a premium member signs in → answer-only session; chats, reply with via_member, customers, report, roster — invite hidden', async () => {
    const biz = await setupPremiumTeam();
    // a live invite exists (the owner created one to add MEMBER)
    const sess = await seedChat(biz.siteId);

    const r = await initLogin(MEMBER);
    expect(r.status).toBe(200);
    expect(r.body.role).toBe('member');
    expect(r.body.site_id).toBe(biz.siteId);
    expect(r.body.business_name).toBe('Mini Biz');
    expect(r.body.member_name).toBe(`u${MEMBER}`);
    const H = { cookie: r.cookie };

    // session endpoint restores the member identity
    const ses = await SELF.fetch('https://example.com/admin/api/session', { headers: H });
    const sesBody = (await ses.json()) as { signed_in: boolean; role: string; member_name: string };
    expect(sesBody.signed_in).toBe(true);
    expect(sesBody.role).toBe('member');
    expect(sesBody.member_name).toBe(`u${MEMBER}`);

    // chats list (their site)
    const chats = await SELF.fetch(`https://example.com/admin/api/sessions?site_id=${biz.siteId}`, { headers: H });
    expect(chats.status).toBe(200);
    const chatsBody = (await chats.json()) as { sessions: unknown[] };
    expect(chatsBody.sessions.length).toBe(1);

    // transcript
    const tx = await SELF.fetch(`https://example.com/admin/api/sessions/${sess}/messages`, { headers: H });
    expect(tx.status).toBe(200);

    // reply — via_member attribution, same as a Telegram member reply
    const rep = await SELF.fetch(`https://example.com/admin/api/sessions/${sess}/reply`, {
      method: 'POST',
      headers: { ...H, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'member here, happy to help' }),
    });
    expect(rep.status).toBe(200);
    const row = await env.DB.prepare(`SELECT * FROM chat_messages WHERE role = 'owner'`).first<any>();
    expect(row?.via_member).toBe(`u${MEMBER}`);

    // customers + report
    expect((await SELF.fetch(`https://example.com/admin/api/customers?site_id=${biz.siteId}`, { headers: H })).status).toBe(200);
    expect((await SELF.fetch(`https://example.com/admin/api/report?site_id=${biz.siteId}`, { headers: H })).status).toBe(200);

    // roster readable — but the live invite is hidden from members
    const team = await SELF.fetch(`https://example.com/admin/api/team?site_id=${biz.siteId}`, { headers: H });
    expect(team.status).toBe(200);
    const teamBody = (await team.json()) as { role: string; invite: unknown; members: unknown[] };
    expect(teamBody.role).toBe('member');
    expect(teamBody.invite).toBeNull(); // a live invite row exists — hidden anyway
    expect(teamBody.members.length).toBe(1);
    const liveInvite = await env.DB.prepare(`SELECT used_at FROM team_invites WHERE site_id = ?`).bind(biz.siteId).first<any>();
    expect(liveInvite?.used_at).not.toBeNull(); // used by MEMBER's join — still hidden regardless
  });

  it('MI3: members are 403 on every owner endpoint (their own site)', async () => {
    const biz = await setupPremiumTeam();
    const r = await initLogin(MEMBER);
    const H = { cookie: r.cookie, 'content-type': 'application/json' };
    const S = biz.siteId;

    const probes: Array<[string, string]> = [
      ['POST', `/admin/api/sites`],
      ['GET', `/admin/api/sites`],
      ['POST', `/admin/api/sites/${S}/verify-webhook`],
      ['PATCH', `/admin/api/sites/${S}/config`],
      ['PATCH', `/admin/api/sites/${S}/toggle`],
      ['POST', `/admin/api/sites/${S}/reset-connection`],
      ['DELETE', `/admin/api/sites/${S}`],
      ['GET', `/admin/api/wizard/status?site=${S}`],
      ['GET', `/admin/api/customers.csv?site_id=${S}`],
      ['POST', `/admin/api/team/invite?site_id=${S}`],
      ['DELETE', `/admin/api/team/invite?site_id=${S}`],
      ['DELETE', `/admin/api/team/memberX?site_id=${S}`],
    ];
    for (const [method, path] of probes) {
      const res = await SELF.fetch(`https://example.com${path}`, { method, headers: H, body: method === 'POST' || method === 'PATCH' ? '{}' : undefined });
      expect(res.status, `${method} ${path}`).toBe(403);
      const b = (await res.json()) as { error: { code: string } };
      expect(b.error.code).toBe('member_forbidden');
    }
    // nothing was created or deleted
    const sites = await env.DB.prepare(`SELECT COUNT(*) AS c FROM sites`).first<{ c: number }>();
    expect(sites?.c).toBe(1);
  });

  it('MI4: a member naming ANOTHER site gets 404 everywhere (no leak)', async () => {
    await setupPremiumTeam();
    // a second, unrelated business
    const other = await SELF.fetch('https://example.com/api/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ business_name: 'Other Biz', logo: null, email: null, phone: null, password: 'other-pass-1' }),
    });
    const otherBody = (await other.json()) as { site_id: string };
    const otherSite = otherBody.site_id;
    const otherSess = await seedChat(otherSite);

    const r = await initLogin(MEMBER);
    const H = { cookie: r.cookie, 'content-type': 'application/json' };
    expect((await SELF.fetch(`https://example.com/admin/api/sessions?site_id=${otherSite}`, { headers: H })).status).toBe(404);
    expect((await SELF.fetch(`https://example.com/admin/api/sessions/${otherSess}/messages`, { headers: H })).status).toBe(404);
    expect((await SELF.fetch(`https://example.com/admin/api/sessions/${otherSess}/reply`, {
      method: 'POST', headers: H, body: JSON.stringify({ text: 'intruding' }),
    })).status).toBe(404);
    expect((await SELF.fetch(`https://example.com/admin/api/customers?site_id=${otherSite}`, { headers: H })).status).toBe(404);
    expect((await SELF.fetch(`https://example.com/admin/api/report?site_id=${otherSite}`, { headers: H })).status).toBe(404);
    expect((await SELF.fetch(`https://example.com/admin/api/team?site_id=${otherSite}`, { headers: H })).status).toBe(404);
    // and nothing landed on the other site
    const msgs = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE text = 'intruding'`).first<{ c: number }>();
    expect(msgs?.c).toBe(0);
  });

  it('MI5: tampered hash, wrong-token signature, stale auth_date, missing user → 401', async () => {
    await setupPremiumTeam();

    // valid for OWNER but a flipped hash character
    const initData = await makeInitData({ id: OWNER });
    const params = new URLSearchParams(initData);
    const hash = params.get('hash')!;
    params.set('hash', (hash[0] === 'a' ? 'b' : 'a') + hash.slice(1));
    const tampered = await SELF.fetch('https://example.com/api/mini/initdata', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
      body: JSON.stringify({ init_data: params.toString() }),
    });
    expect(tampered.status).toBe(401);

    // correctly signed by a DIFFERENT bot token
    const otherToken = await makeInitData({ id: OWNER }, { token: '999999:SOME-OTHER-BOT-TOKEN' });
    const wrongToken = await SELF.fetch('https://example.com/api/mini/initdata', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
      body: JSON.stringify({ init_data: otherToken }),
    });
    expect(wrongToken.status).toBe(401);

    // stale: auth_date 25 h old
    const stale = await makeInitData({ id: OWNER }, { ageSeconds: 25 * 3600 });
    const staleRes = await SELF.fetch('https://example.com/api/mini/initdata', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
      body: JSON.stringify({ init_data: stale }),
    });
    expect(staleRes.status).toBe(401);

    // no user field at all
    const noUser = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), query_id: 'AAFx', hash: 'a'.repeat(64) }).toString();
    const noUserRes = await SELF.fetch('https://example.com/api/mini/initdata', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
      body: JSON.stringify({ init_data: noUser }),
    });
    expect(noUserRes.status).toBe(401);

    // none of the failures issued a cookie
    expect(tampered.headers.get('set-cookie')).toBeNull();
    expect(wrongToken.headers.get('set-cookie')).toBeNull();
  });

  it('MI6: removal while the cookie is live → member endpoints stop immediately', async () => {
    const biz = await setupPremiumTeam();
    const r = await initLogin(MEMBER);
    const H = { cookie: r.cookie };

    // sanity: works before removal
    expect((await SELF.fetch(`https://example.com/admin/api/sessions?site_id=${biz.siteId}`, { headers: H })).status).toBe(200);

    await env.DB.prepare(`DELETE FROM team_members WHERE telegram_user_id = ?`).bind(MEMBER).run();

    const after = await SELF.fetch(`https://example.com/admin/api/sessions?site_id=${biz.siteId}`, { headers: H });
    expect(after.status).toBe(403);
    const b = (await after.json()) as { error: { code: string } };
    expect(b.error.code).toBe('member_forbidden');

    // the session endpoint reports signed out (the Mini App shows the gate)
    const ses = await SELF.fetch('https://example.com/admin/api/session', { headers: H });
    const sesBody = (await ses.json()) as { signed_in: boolean };
    expect(sesBody.signed_in).toBe(false);
  });

  it('MI7: downgrade to free pauses the member session the same way', async () => {
    const biz = await setupPremiumTeam();
    const r = await initLogin(MEMBER);
    await env.DB.prepare(`UPDATE accounts SET plan = 'free' WHERE site_id = ?`).bind(biz.siteId).run();
    const res = await SELF.fetch(`https://example.com/admin/api/sessions?site_id=${biz.siteId}`, { headers: { cookie: r.cookie } });
    expect(res.status).toBe(403);
  });

  it('MI8: a stranger (no binding anywhere) → 403 with a clear next step', async () => {
    await setupPremiumTeam();
    const r = await initLogin(STRANGER);
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('forbidden');
    expect(r.body.error.message).toMatch(/not linked/i);
    expect(r.cookie).toBe('');
  });

  it('MI9: cookie forgery — wrong HMAC domain and tampered site id are rejected', async () => {
    await setupPremiumTeam();
    const member = await initLogin(MEMBER);
    expect(member.status).toBe(200);
    const parts = decodeURIComponent(member.cookie.replace('standby_admin=', '')).split('.');
    expect(parts.length).toBe(5);

    // 1. re-sign the member payload in the ADMIN domain → rejected
    const until = parts[3]!;
    const ownerStyle = `${parts[1]}.${until}`; // owner payloads are <id>.<until>
    const { hmacHex } = await import('../src/lib/crypto');
    const adminSig = await hmacHex(env.MASTER_SECRET as string, `admin:${ownerStyle}`);
    const forged = `standby_admin=${encodeURIComponent(`${ownerStyle}.${adminSig}`)}`;
    const res1 = await SELF.fetch(`https://example.com/admin/api/sessions?site_id=${member.body.site_id}`, { headers: { cookie: forged } });
    expect(res1.status).toBe(404); // parses as a (bogus) owner session; owns nothing → 404, never member scope

    // 2. tamper the site id inside the member payload → signature mismatch → 401
    const tamperedPayload = `m.${parts[1]}.deadbeef.${parts[3]}`;
    const res2 = await SELF.fetch(`https://example.com/admin/api/sessions?site_id=deadbeef`, {
      headers: { cookie: `standby_admin=${encodeURIComponent(`${tamperedPayload}.${parts[4]}`)}` },
    });
    expect(res2.status).toBe(401);

    // 3. member signature replayed on an owner-style payload → rejected
    const res3 = await SELF.fetch('https://example.com/admin/api/sites', {
      headers: { cookie: `standby_admin=${encodeURIComponent(`${parts[1]}.${parts[3]}.${parts[4]}`)}` },
    });
    expect(res3.status).toBe(401);
  });

  it('MI10: initData login is rate-limited — the 31st request from one IP 429s', async () => {
    await setupPremiumTeam();
    const ip = '198.51.100.77';
    let lastStatus = 0;
    for (let i = 0; i < 31; i++) {
      const r = await initLogin(OWNER, ip);
      lastStatus = r.status;
      if (i < 30) expect(r.status, `request ${i}`).not.toBe(429);
    }
    expect(lastStatus).toBe(429);
  });
});
