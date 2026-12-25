// Workspace switching tests (Pass 8) — one Telegram account, several
// businesses: its own (owner role) plus every premium team it joined
// (answer-only member role).
//   SW1  workspaces in /admin/api/session: own business first, then premium
//        teams; single-workspace users get one entry; non-teams don't list
//   SW2  owner switches to a joined team → MEMBER cookie pinned to that site
//        (reply works with via_member; invite hidden; owner-only 403)
//   SW3  member switches back to their own business site id → OWNER cookie,
//        full owner capabilities return (invite creation works)
//   SW4  switch to a site whose membership was REMOVED → 403
//   SW5  switch to a downgraded (free) team site → 403
//   SW6  a member-only account (owns nothing) switching to null → 403
//   SW7  unauthenticated switch → 401
//   SW8  member of TWO teams: initData defaults to the first joined;
//        switching to the second pins the member cookie to it
//   SW9  switching to an unrelated site id → 403 (same message as a removed
//        member — no existence oracle)
//   SW10 after switching to member mode, /admin/api/session reports the
//        member shape scoped to that site (reopen/restore path)
//
// Test-env note: api.telegram.org is unreachable, so Telegram sends fail
// and land in the outbox — irrelevant here; these tests only exercise
// sessions, switching, and capability scoping.

import { env, exports } from 'cloudflare:workers';
import { describe, it, expect, beforeEach } from 'vitest';

const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;
const SECRET = 'test-shared-secret';
const BOT_TOKEN = '123456:TEST-AUTH-BOT-TOKEN';

const OWNER = 500; // owns a business AND joins a team (the switcher user)
const TEAM_OWNER = 510; // owns the premium team business
const MEMBER_ONLY = 520; // joins a team, owns nothing
const TG_USER_A = 530; // first team member of two
const TG_USER_B = 540; // owner of the second team business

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

/** Register a business, bind `ownerTg` via the shared bot, optionally make it
 *  premium, and return the owner's Mini App session cookie. */
async function setupBusiness(opts: { name: string; ownerTg: number; plan?: 'free' | 'premium' }): Promise<{
  userId: string; siteId: string; cookie: string;
}> {
  const reg = await SELF.fetch('https://example.com/api/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp() },
    body: JSON.stringify({
      business_name: opts.name, logo: null, email: null, phone: null,
      password: 'sw-pass-123',
    }),
  });
  expect(reg.status).toBe(200);
  const regBody = (await reg.json()) as { ok: boolean; user_id: string; site_id: string };
  expect(regBody.ok).toBe(true);
  if (opts.plan === 'premium') {
    await env.DB.prepare(`UPDATE accounts SET plan = 'premium' WHERE user_id = ?`).bind(regBody.user_id).run();
  }
  await SELF.fetch(sharedUpdate({ fromId: opts.ownerTg, chatId: opts.ownerTg, text: regBody.user_id }));
  const login = await SELF.fetch('https://example.com/api/mini/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
    body: JSON.stringify({ user_id: regBody.user_id, password: 'sw-pass-123' }),
  });
  expect(login.status).toBe(200);
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
  return { userId: regBody.user_id, siteId: regBody.site_id, cookie };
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
    body: JSON.stringify({ update_id: Math.floor(Math.random() * 1000000), message }),
  });
}

/** Telegram's client-side initData computation, verbatim. */
async function makeInitData(user: { id: number; username?: string }): Promise<string> {
  const params: Record<string, string> = {
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: `AAF${Math.random().toString(36).slice(2, 12)}`,
    user: JSON.stringify(user),
  };
  const enc = new TextEncoder();
  const secretKey = await crypto.subtle.importKey(
    'raw', enc.encode('WebAppData'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const secret = await crypto.subtle.sign('HMAC', secretKey, enc.encode(BOT_TOKEN));
  const hmacKey = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const checkString = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('\n');
  const hash = Array.from(
    new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, enc.encode(checkString))),
    (x) => x.toString(16).padStart(2, '0'),
  ).join('');
  return new URLSearchParams({ ...params, hash }).toString();
}

/** Invite `memberTg` into a premium business and have them join via the bot. */
async function joinTeam(ownerCookie: string, siteId: string, memberTg: number): Promise<void> {
  const inv = await SELF.fetch(`https://example.com/admin/api/team/invite?site_id=${siteId}`, {
    method: 'POST', headers: { cookie: ownerCookie },
  });
  expect(inv.status).toBe(200);
  const code = ((await inv.json()) as { code: string }).code;
  await SELF.fetch(sharedUpdate({ fromId: memberTg, chatId: memberTg, text: `/start ${code}` }));
}

const postSwitch = (cookie: string | null, siteId: string | null) =>
  SELF.fetch('https://example.com/admin/api/switch', {
    method: 'POST',
    headers: siteId !== null && cookie !== null
      ? { cookie, 'content-type': 'application/json' }
      : (cookie !== null ? { cookie, 'content-type': 'application/json' } : { 'content-type': 'application/json' }),
    body: JSON.stringify({ site_id: siteId }),
  });

describe('Pass 8 — Mini App workspace switching', () => {
  it('SW1: session workspaces — own business first, then premium teams; singles stay single', async () => {
    const own = await setupBusiness({ name: 'Own Biz', ownerTg: OWNER });
    const team = await setupBusiness({ name: 'Team Biz', ownerTg: TEAM_OWNER, plan: 'premium' });
    await joinTeam(team.cookie, team.siteId, OWNER);

    const res = await SELF.fetch('https://example.com/admin/api/session', { headers: { cookie: own.cookie } });
    expect(res.status).toBe(200);
    const b = (await res.json()) as {
      workspaces: Array<{ kind: string; site_id: string; business_name: string; member_name?: string }>;
    };
    expect(b.workspaces).toHaveLength(2);
    expect(b.workspaces[0]!.kind).toBe('owner');
    expect(b.workspaces[0]!.site_id).toBe(own.siteId);
    expect(b.workspaces[1]!.kind).toBe('member');
    expect(b.workspaces[1]!.site_id).toBe(team.siteId);
    expect(b.workspaces[1]!.member_name).toBe(`u${OWNER}`);

    // single-workspace user: the team owner sees exactly their own business
    const res2 = await SELF.fetch('https://example.com/admin/api/session', { headers: { cookie: team.cookie } });
    const b2 = (await res2.json()) as { workspaces: Array<{ kind: string }> };
    expect(b2.workspaces).toHaveLength(1);
    expect(b2.workspaces[0]!.kind).toBe('owner');
  });

  it('SW2: owner switches to a joined team → member cookie pinned to that site', async () => {
    const own = await setupBusiness({ name: 'Own Biz', ownerTg: OWNER });
    const team = await setupBusiness({ name: 'Team Biz', ownerTg: TEAM_OWNER, plan: 'premium' });
    await joinTeam(team.cookie, team.siteId, OWNER);

    const res = await postSwitch(own.cookie, team.siteId);
    expect(res.status).toBe(200);
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie.startsWith('standby_admin=m.')).toBe(true); // member-domain signature
    const memberCookie = setCookie.split(';')[0]!;

    const body = (await res.json()) as { role: string; site_id: string; business_name: string };
    expect(body.role).toBe('member');
    expect(body.site_id).toBe(team.siteId);

    // capabilities follow the member rule everywhere: reply works (seeded
    // session), the live invite stays hidden, an owner-only call 403s
    const sid = crypto.randomUUID();
    const vid = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO visitors (id, site_id, display_name, first_seen, last_active) VALUES (?, ?, 'Karim', ?, ?)`)
        .bind(vid, team.siteId, new Date().toISOString(), new Date().toISOString()),
      env.DB.prepare(`INSERT INTO sessions (id, site_id, visitor_id, page_url) VALUES (?, ?, ?, '/x')`)
        .bind(sid, team.siteId, vid),
    ]);
    const reply = await SELF.fetch(`https://example.com/admin/api/sessions/${sid}/reply`, {
      method: 'POST',
      headers: { cookie: memberCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'member answer' }),
    });
    expect(reply.status).toBe(200);
    const via = (await reply.json()) as { via_member: string };
    expect(via.via_member).toBe(`u${OWNER}`);

    const teamGet = await SELF.fetch(`https://example.com/admin/api/team?site_id=${team.siteId}`, { headers: { cookie: memberCookie } });
    expect(teamGet.status).toBe(200);
    const teamBody = (await teamGet.json()) as { invite: unknown };
    expect(teamBody.invite).toBeNull(); // hidden from members

    const inviteTry = await SELF.fetch(`https://example.com/admin/api/team/invite?site_id=${team.siteId}`, {
      method: 'POST', headers: { cookie: memberCookie },
    });
    expect(inviteTry.status).toBe(403);
  });

  it('SW3: member switches back to their own business → owner cookie, full capabilities', async () => {
    const own = await setupBusiness({ name: 'Own Biz', ownerTg: OWNER });
    const team = await setupBusiness({ name: 'Team Biz', ownerTg: TEAM_OWNER, plan: 'premium' });
    await joinTeam(team.cookie, team.siteId, OWNER);

    // into member mode
    const m = await postSwitch(own.cookie, team.siteId);
    expect(m.status).toBe(200);
    const memberCookie = (m.headers.get('set-cookie') ?? '').split(';')[0]!;

    // and back: picker sends the OWN business site id → normalized owner mode
    const back = await postSwitch(memberCookie, own.siteId);
    expect(back.status).toBe(200);
    const setCookie = back.headers.get('set-cookie') ?? '';
    expect(setCookie.startsWith('standby_admin=m.')).toBe(false); // owner-domain signature
    const ownerCookie = setCookie.split(';')[0]!;
    const body = (await back.json()) as { role: string; site_id: string };
    expect(body.role).toBe('owner');
    expect(body.site_id).toBe(own.siteId);

    // owner capabilities return: an owner-only endpoint that 403s for
    // members now succeeds (site creation on the free quota: 1 → 2 sites)
    const create = await SELF.fetch('https://example.com/admin/api/sites', {
      method: 'POST',
      headers: { cookie: ownerCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ bot_token: '' }),
    });
    expect(create.status).toBe(200); // member_forbidden is gone
  });

  it('SW4: switch to a site whose membership was REMOVED → 403', async () => {
    const own = await setupBusiness({ name: 'Own Biz', ownerTg: OWNER });
    const team = await setupBusiness({ name: 'Team Biz', ownerTg: TEAM_OWNER, plan: 'premium' });
    await joinTeam(team.cookie, team.siteId, OWNER);
    const row = await env.DB.prepare(`SELECT id FROM team_members WHERE site_id = ? AND telegram_user_id = ?`)
      .bind(team.siteId, OWNER).first<{ id: string }>();
    await env.DB.prepare(`DELETE FROM team_members WHERE id = ?`).bind(row!.id).run();

    const res = await postSwitch(own.cookie, team.siteId);
    expect(res.status).toBe(403);
    const b = (await res.json()) as { error: { code: string } };
    expect(b.error.code).toBe('forbidden');
  });

  it('SW5: switch to a downgraded (free) team site → 403', async () => {
    const own = await setupBusiness({ name: 'Own Biz', ownerTg: OWNER });
    const team = await setupBusiness({ name: 'Team Biz', ownerTg: TEAM_OWNER, plan: 'premium' });
    await joinTeam(team.cookie, team.siteId, OWNER);
    await env.DB.prepare(`UPDATE accounts SET plan = 'free' WHERE site_id = ?`).bind(team.siteId).run();

    const res = await postSwitch(own.cookie, team.siteId);
    expect(res.status).toBe(403);
  });

  it('SW6: a member-only account switching to null (own dashboard) → 403', async () => {
    const team = await setupBusiness({ name: 'Team Biz', ownerTg: TEAM_OWNER, plan: 'premium' });
    await joinTeam(team.cookie, team.siteId, MEMBER_ONLY);
    const init = await SELF.fetch('https://example.com/api/mini/initdata', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ init_data: await makeInitData({ id: MEMBER_ONLY, username: `u${MEMBER_ONLY}` }) }),
    });
    expect(init.status).toBe(200);
    const memberCookie = (init.headers.get('set-cookie') ?? '').split(';')[0]!;

    const res = await postSwitch(memberCookie, null);
    expect(res.status).toBe(403);
    const b = (await res.json()) as { error: { code: string; message: string } };
    expect(b.error.message).toContain('register');
  });

  it('SW7: unauthenticated switch → 401', async () => {
    const res = await postSwitch(null, null);
    expect(res.status).toBe(401);
  });

  it('SW8: member of TWO teams — initData defaults to the first joined; switching to the second pins it', async () => {
    const teamA = await setupBusiness({ name: 'Team A', ownerTg: TG_USER_B, plan: 'premium' });
    const teamB = await setupBusiness({ name: 'Team B', ownerTg: TEAM_OWNER, plan: 'premium' });
    await joinTeam(teamA.cookie, teamA.siteId, TG_USER_A);
    await joinTeam(teamB.cookie, teamB.siteId, TG_USER_A);

    // initData: no own business → member of the FIRST joined team (Team A)
    const init = await SELF.fetch('https://example.com/api/mini/initdata', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ init_data: await makeInitData({ id: TG_USER_A, username: `u${TG_USER_A}` }) }),
    });
    expect(init.status).toBe(200);
    const initBody = (await init.json()) as { role: string; site_id: string };
    expect(initBody.role).toBe('member');
    expect(initBody.site_id).toBe(teamA.siteId);
    const cookieA = (init.headers.get('set-cookie') ?? '').split(';')[0]!;

    // session lists both teams
    const sess = await SELF.fetch('https://example.com/admin/api/session', { headers: { cookie: cookieA } });
    const sessBody = (await sess.json()) as { workspaces: Array<{ kind: string; site_id: string }> };
    expect(sessBody.workspaces).toHaveLength(2);

    // switch to Team B → member cookie pinned to B
    const res = await postSwitch(cookieA, teamB.siteId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { role: string; site_id: string };
    expect(body.role).toBe('member');
    expect(body.site_id).toBe(teamB.siteId);
    const cookieB = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
    expect(cookieB.startsWith('standby_admin=m.')).toBe(true);

    // B-scoped: Team B roster readable, Team A invisible (404)
    const onB = await SELF.fetch(`https://example.com/admin/api/team?site_id=${teamB.siteId}`, { headers: { cookie: cookieB } });
    expect(onB.status).toBe(200);
    const onA = await SELF.fetch(`https://example.com/admin/api/team?site_id=${teamA.siteId}`, { headers: { cookie: cookieB } });
    expect(onA.status).toBe(404);
  });

  it('SW9: switching to an unrelated site id → 403, same message as a removed member (no oracle)', async () => {
    const own = await setupBusiness({ name: 'Own Biz', ownerTg: OWNER });
    const team = await setupBusiness({ name: 'Team Biz', ownerTg: TEAM_OWNER, plan: 'premium' });
    await joinTeam(team.cookie, team.siteId, OWNER);

    // a site that exists but has nothing to do with this user
    const stranger = await setupBusiness({ name: 'Stranger Biz', ownerTg: TG_USER_B });
    const r1 = await postSwitch(own.cookie, stranger.siteId);
    expect(r1.status).toBe(403);
    const msg1 = ((await r1.json()) as { error: { message: string } }).error.message;
    expect(msg1).toBe('You are not a member of that business — ask the owner for a team invite');

    // a site that does not exist at all → the SAME message
    const r2 = await postSwitch(own.cookie, 'no-such-site-id-000');
    expect(r2.status).toBe(403);
    const msg2 = ((await r2.json()) as { error: { message: string } }).error.message;
    expect(msg2).toBe(msg1);
  });

  it('SW10: after switching to member mode, session restore reports the member shape scoped to that site', async () => {
    const own = await setupBusiness({ name: 'Own Biz', ownerTg: OWNER });
    const team = await setupBusiness({ name: 'Team Biz', ownerTg: TEAM_OWNER, plan: 'premium' });
    await joinTeam(team.cookie, team.siteId, OWNER);

    const res = await postSwitch(own.cookie, team.siteId);
    expect(res.status).toBe(200);
    const memberCookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;

    // app reopen: GET /admin/api/session with the member cookie
    const sess = await SELF.fetch('https://example.com/admin/api/session', { headers: { cookie: memberCookie } });
    expect(sess.status).toBe(200);
    const b = (await sess.json()) as {
      signed_in: boolean; role: string; site_id: string; business_name: string; member_name: string;
      workspaces: Array<{ kind: string }>;
    };
    expect(b.signed_in).toBe(true);
    expect(b.role).toBe('member');
    expect(b.site_id).toBe(team.siteId);
    expect(b.business_name).toBe('Team Biz');
    expect(b.member_name).toBe(`u${OWNER}`);
    expect(b.workspaces).toHaveLength(2); // own biz + the team — the switcher survives reopen
  });
});
