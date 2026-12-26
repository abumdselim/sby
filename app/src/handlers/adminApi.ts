// Standby — the owner dashboard API (/admin/api/*) and magic-link auth.
//
// TWO-BOT TOPOLOGY: the AUTH BOT (env.AUTH_BOT_TOKEN, deployment-level)
// exists ONLY to deliver dashboard magic links, so a brand-new owner with
// NO site bot connected can always sign in. Site bots carry customer chats
// and are never mixed with auth traffic.
//
// TWO SESSION ROLES (Pass 6): an OWNER session (magic link, Mini App
// password, or initData for a bound account owner) is the full dashboard.
// A MEMBER session (initData for a premium team member) is answer-only:
// chats, customers, report — never settings, sites, or team management.
// Membership + plan are re-verified on EVERY request, so removal or a
// downgrade pauses the member instantly (same rule as the Telegram path).
//
// Ownership is derived from the signed session cookie → telegram_user_id →
// sites. A site_id from the client is NEVER trusted, only verified against
// ownership (requireOwnedSite). Cross-owner access returns 404, not 403 —
// don't reveal existence.

import type { Env, SiteRow, SiteConfigRow, ChatMessageRow, SessionRow, VisitorRow } from '../lib/types';
import {
  ApiError, jsonOk, newId, newSiteKey, newTeamInviteCode, MAX_TEAM_MEMBERS, nowIso,
  PREMIUM_CODE_RE,
} from '../lib/types';
import { hmacHex, sealSecret, openSecret, redactToken, timingSafeEqual, ipHash, hashPassword, verifyPassword } from '../lib/crypto';
import { callBotApi, setWebhookWithSecret, getBotUsername, deleteWebhook } from '../lib/telegram';
import { checkLimits } from '../lib/ratelimit';
import type { RateLimiter, OwnerPusher, RoomApi } from '../lib/ratelimit';
import { MAX_ATTEMPTS } from '../lib/outbox';
import { attemptPendingRow, type PendingRowWithSite } from './scheduled';
import { lookupConfig } from './chatApi';
import { dailyLimitFor, featuresForSite, planForSite } from '../lib/plan';
import { enqueueReportNow } from '../lib/reports';

const ADMIN_COOKIE = 'standby_admin';
const SESSION_DAYS = 7;
const HANDLE_RE = /^@[a-zA-Z][a-zA-Z0-9_]{4,30}$/;
const BOT_TOKEN_RE = /^[0-9]+:[A-Za-z0-9_-]{30,}$/;

/** A signed dashboard session. Owners act on every site they own; a member
 *  is pinned to the ONE site they joined (the site id is inside the signed
 *  cookie, so a member cannot even name another site into scope). */
export interface AdminSession {
  tgUserId: number;
  role: 'owner' | 'member';
  siteId: string | null; // members only — from the signed cookie
}

// ---- auth ----

/** Signed admin-session cookie for a telegram_user_id (7 days). Shared by
 *  the magic-link consume path, the Mini App password login, and the
 *  initData login for bound owners. */
export async function issueAdminCookie(env: Env, tgUserId: number): Promise<string> {
  const until = Date.now() + SESSION_DAYS * 24 * 3600 * 1000;
  const payload = `${tgUserId}.${until}`;
  const sig = await hmacHex(env.MASTER_SECRET, `admin:${payload}`);
  return `${ADMIN_COOKIE}=${encodeURIComponent(payload + '.' + sig)}; Path=/; Max-Age=${SESSION_DAYS * 24 * 3600}; HttpOnly; Secure; SameSite=Lax`;
}

/** Signed MEMBER cookie: `m.<tgUserId>.<siteId>.<until>` — a separate HMAC
 *  domain (`member:`), so an owner signature can never be replayed as a
 *  member payload and vice versa. Answer-only scope, same 7-day ceiling. */
export async function issueMemberCookie(env: Env, tgUserId: number, siteId: string): Promise<string> {
  const until = Date.now() + SESSION_DAYS * 24 * 3600 * 1000;
  const payload = `m.${tgUserId}.${siteId}.${until}`;
  const sig = await hmacHex(env.MASTER_SECRET, `member:${payload}`);
  return `${ADMIN_COOKIE}=${encodeURIComponent(payload + '.' + sig)}; Path=/; Max-Age=${SESSION_DAYS * 24 * 3600}; HttpOnly; Secure; SameSite=Lax`;
}

export async function readAdminSession(request: Request, env: Env): Promise<AdminSession | null> {
  const raw = request.headers.get('cookie') ?? '';
  const m = /(?:^|;\s*)standby_admin=([^;]+)/.exec(raw);
  if (!m) return null;
  const decoded = decodeURIComponent(m[1]!);
  const parts = decoded.split('.');
  if (parts.length === 3) {
    // owner payload: <tgUserId>.<until>.<sig>
    const tgUserId = Number(parts[0]);
    const until = Number(parts[1]);
    const sig = parts[2]!;
    if (!tgUserId || !until || until < Date.now()) return null;
    const expect = await hmacHex(env.MASTER_SECRET, `admin:${tgUserId}.${until}`);
    if (!(await timingSafeEqual(sig, expect))) return null;
    return { tgUserId, role: 'owner', siteId: null };
  }
  if (parts.length === 5 && parts[0] === 'm') {
    // member payload: m.<tgUserId>.<siteId>.<until>.<sig>
    const tgUserId = Number(parts[1]);
    const siteId = parts[2]!;
    const until = Number(parts[3]);
    const sig = parts[4]!;
    if (!tgUserId || !siteId || !until || until < Date.now()) return null;
    const expect = await hmacHex(env.MASTER_SECRET, `member:m.${tgUserId}.${siteId}.${until}`);
    if (!(await timingSafeEqual(sig, expect))) return null;
    return { tgUserId, role: 'member', siteId };
  }
  return null;
}

async function requireAdmin(request: Request, env: Env): Promise<AdminSession> {
  const s = await readAdminSession(request, env);
  if (s === null) throw new ApiError(401, 'unauthorized', 'sign in required');
  return s;
}

// ---- workspace switching (Pass 8) ----

export interface Workspace {
  kind: 'owner' | 'member';
  site_id: string;
  business_name: string;
  member_name?: string;
}

/** The workspaces one Telegram account can operate: its OWN business
 *  (registered account, or legacy site ownership) plus every PREMIUM team
 *  it joined. Own business always lists first. Only premium memberships
 *  appear — a downgrade pauses team access instantly, everywhere, the
 *  same rule as the message path. Indexed lookups: accounts(telegram_user_id)
 *  and team_members(telegram_user_id, site_id) (0009). */
async function workspacesFor(env: Env, tgUserId: number): Promise<Workspace[]> {
  const list: Workspace[] = [];
  const own = await env.DB.prepare(
    `SELECT site_id, business_name FROM accounts WHERE telegram_user_id = ?`,
  )
    .bind(tgUserId)
    .first<{ site_id: string; business_name: string }>();
  if (own) {
    list.push({ kind: 'owner', site_id: own.site_id, business_name: own.business_name });
  } else {
    // legacy per-bot owner (magic-link crowd): first site stands in for the
    // dashboard, exactly like the initData resolution order
    const legacy = await env.DB.prepare(
      `SELECT id, domain FROM sites WHERE owner_telegram_user_id = ? ORDER BY created_at ASC LIMIT 1`,
    )
      .bind(tgUserId)
      .first<{ id: string; domain: string | null }>();
    if (legacy) list.push({ kind: 'owner', site_id: legacy.id, business_name: legacy.domain ?? 'Your business' });
  }
  const teams = await env.DB.prepare(
    `SELECT m.site_id, m.display_name, a.business_name
     FROM team_members m JOIN accounts a ON a.site_id = m.site_id
     WHERE m.telegram_user_id = ? AND a.plan = 'premium'
     ORDER BY m.joined_at ASC`,
  )
    .bind(tgUserId)
    .all<{ site_id: string; display_name: string | null; business_name: string }>();
  for (const t of teams.results) {
    if (own && t.site_id === own.site_id) continue; // never a member of your own business
    list.push({ kind: 'member', site_id: t.site_id, business_name: t.business_name, member_name: t.display_name ?? 'member' });
  }
  return list;
}

/** Owner-only gate for management endpoints (sites, config, team admin,
 *  wizard). Members get a 403 naming what they can do instead. */
async function requireOwner(request: Request, env: Env): Promise<number> {
  const s = await requireAdmin(request, env);
  if (s.role !== 'owner') {
    throw new ApiError(403, 'member_forbidden', 'Team members answer chats — settings and team management stay with the owner');
  }
  return s.tgUserId;
}

/** Ownership derived from the session — never from a client-supplied site_id.
 *  Sites are OWNED at creation (owner_telegram_user_id from the session);
 *  the /start claim later binds the chat id. Unclaimed sites still belong
 *  to their creator, so the wizard works before Start is pressed.
 *
 *  MEMBER sessions: the site id must equal the one inside their signed
 *  cookie (a member naming ANY other site gets a plain 404), and membership
 *  + premium plan are re-verified from D1 on every call — removal or
 *  downgrade pauses access instantly. */
async function requireOwnedSite(request: Request, env: Env, siteId: string): Promise<SiteRow> {
  const session = await requireAdmin(request, env);
  if (session.role === 'member') {
    if (!session.siteId || session.siteId !== siteId) throw new ApiError(404, 'not_found', 'no such site');
    const member = await env.DB.prepare(
      `SELECT 1 AS x FROM team_members m JOIN accounts a ON a.site_id = m.site_id
       WHERE m.site_id = ? AND m.telegram_user_id = ? AND a.plan = 'premium'`,
    )
      .bind(siteId, session.tgUserId)
      .first<{ x: number }>();
    if (!member) {
      throw new ApiError(403, 'member_forbidden', 'Your team access was removed or the plan changed — ask the business owner');
    }
    const site = await env.DB.prepare(`SELECT * FROM sites WHERE id = ?`).bind(siteId).first<SiteRow>();
    if (!site) throw new ApiError(404, 'not_found', 'no such site');
    return site;
  }
  const site = await env.DB.prepare(
    `SELECT * FROM sites WHERE id = ? AND owner_telegram_user_id = ?`,
  )
    .bind(siteId, session.tgUserId)
    .first<SiteRow>();
  if (!site) throw new ApiError(404, 'not_found', 'no such site'); // 404, not 403
  return site;
}

/** Owner-only variant: management endpoints never admit member sessions,
 *  even for the member's own site. */
async function requireOwnedSiteOwner(request: Request, env: Env, siteId: string): Promise<SiteRow> {
  await requireOwner(request, env);
  return requireOwnedSite(request, env, siteId);
}

// ---- route table ----

export async function handleAdmin(request: Request, env: Env, path: string): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method;
  const parts = path.replace(/^\/admin\/api\/?/, '').split('/').filter(Boolean);
  const head = parts[0] ?? '';

  // POST /admin/api/login {handle}
  if (head === 'login' && method === 'POST') {
    const body = (await request.json().catch(() => null)) as { handle?: string } | null;
    const handle = body?.handle ?? '';
    if (!HANDLE_RE.test(handle)) throw new ApiError(400, 'bad_request', 'handle must look like @user');

    // Per-IP brute-force protection: IpGuard DO, 3 attempts / 10 min.
    const ip = request.headers.get('cf-connecting-ip') ?? '0.0.0.0';
    const ipKey = await ipHash(env.IP_PEPPER, ip);
    const guard = env.IP_GUARD.get(env.IP_GUARD.idFromName(`login:${ipKey}`)) as unknown as RateLimiter;
    const rl = await checkLimits(guard, 'login', [{ limit: 3, windowMs: 10 * 60_000 }]);
    if (!rl.allowed) throw new ApiError(429, 'rate_limited', 'Too many attempts; wait 10 minutes', rl.retryAfterMs);

    const token = Array.from(crypto.getRandomValues(new Uint8Array(24)), (x) => x.toString(16).padStart(2, '0')).join('');
    const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString();

    // Resolve the handle to a numeric telegram_user_id. Bots cannot DM a
    // private chat by @handle — only by numeric id, and only if the user has
    // pressed Start on the bot. admin_users holds ids captured at /start.
    const bare = handle.replace(/^@/, '');
    const known = await env.DB.prepare(
      `SELECT telegram_user_id FROM admin_users WHERE lower(handle) = lower(?)`,
    )
      .bind(bare)
      .first<{ telegram_user_id: number }>();
    if (!known) {
      return jsonOk({
        sent: false,
        reason: 'open telegram, press Start on the bot, then try again',
      });
    }
    const tgUserId = known.telegram_user_id;

    await env.DB.prepare(
      `INSERT INTO login_tokens (token, telegram_handle, telegram_user_id, expires_at) VALUES (?, ?, ?, ?)`,
    )
      .bind(token, bare, tgUserId, expires)
      .run();

    const link = `https://${url.host}/admin/auth?token=${token}`;
    const dm = await callBotApi('sendMessage', env.AUTH_BOT_TOKEN, {
      chat_id: tgUserId,
      text: `Sign in to Standby:\n${link}\nThis link works once and expires in 15 minutes.`,
    });
    if (!dm.ok) {
      // The auth bot can only DM people who started it — say so, plainly.
      return jsonOk({ sent: false, reason: 'open telegram, press Start on the auth bot, then try again' });
    }
    return jsonOk({ sent: true });
  }

  // GET /admin/auth?token=...  (magic-link consume; not under /admin/api but adjacent)
  if (path === '/admin/auth' && method === 'GET') {
    const token = url.searchParams.get('token') ?? '';
    const row = await env.DB.prepare(
      `SELECT * FROM login_tokens WHERE token = ? AND used_at IS NULL AND expires_at > ?`,
    )
      .bind(token, nowIso())
      .first<{ token: string; telegram_handle: string; telegram_user_id: number | null }>();
    if (!row) throw new ApiError(404, 'not_found', 'link expired or used');

    // The numeric id was resolved at login time (captured from /start).
    const tgUserId = row.telegram_user_id;
    if (!tgUserId) throw new ApiError(400, 'bad_request', 'no identity on this link; log in again');

    // Mark used + backfill admin_users in one atomic batch.
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO admin_users (telegram_user_id, handle, created_at) VALUES (?, ?, ?)
         ON CONFLICT(telegram_user_id) DO UPDATE SET handle = excluded.handle`,
      ).bind(tgUserId, row.telegram_handle, nowIso()),
      env.DB.prepare(`UPDATE login_tokens SET used_at = ? WHERE token = ?`).bind(nowIso(), token),
    ]);

    const res = Response.redirect(`https://${url.host}/admin/#/sites`, 302);
    const headers = new Headers(res.headers);
    headers.append('set-cookie', await issueAdminCookie(env, tgUserId));
    return new Response(null, { status: 302, headers });
  }

  // GET /admin/api/session — who is signed in (the Mini App restores its
  // UI from this on reopen: role, site scope, business name). Pass 8 adds
  // `workspaces` — the businesses this Telegram account can operate (own +
  // premium teams) — so the app can offer the workspace switcher when there
  // is more than one.
  if (head === 'session' && method === 'GET') {
    const s = await readAdminSession(request, env);
    if (s === null) return jsonOk({ signed_in: false });
    const workspaces = await workspacesFor(env, s.tgUserId);
    if (s.role === 'member') {
      const row = await env.DB.prepare(
        `SELECT m.display_name, a.business_name, a.plan, s.id AS site_id
         FROM team_members m JOIN accounts a ON a.site_id = m.site_id JOIN sites s ON s.id = m.site_id
         WHERE m.site_id = ? AND m.telegram_user_id = ? AND a.plan = 'premium'`,
      )
        .bind(s.siteId, s.tgUserId)
        .first<{ display_name: string | null; business_name: string; plan: string; site_id: string }>();
      if (!row) return jsonOk({ signed_in: false }); // removed/downgraded: behave as logged out
      return jsonOk({
        signed_in: true,
        role: 'member',
        site_id: row.site_id,
        business_name: row.business_name,
        member_name: row.display_name ?? 'member',
        plan: row.plan,
        workspaces,
      });
    }
    const u = await env.DB.prepare(`SELECT handle FROM admin_users WHERE telegram_user_id = ?`)
      .bind(s.tgUserId)
      .first<{ handle: string }>();
    const acct = await env.DB.prepare(
      `SELECT site_id, business_name, plan, user_id FROM accounts WHERE telegram_user_id = ?`,
    )
      .bind(s.tgUserId)
      .first<{ site_id: string; business_name: string; plan: string; user_id: string }>();
    return jsonOk({
      signed_in: true,
      handle: u?.handle ?? null,
      role: 'owner',
      site_id: acct?.site_id ?? null,
      business_name: acct?.business_name ?? null,
      plan: acct?.plan ?? null,
      user_id: acct?.user_id ?? null, // Pass 11: the /premium/ checkout link needs it (?user=…)
      workspaces,
    });
  }

  // POST /admin/api/logout
  if (head === 'logout' && method === 'POST') {
    const res = jsonOk({ ok: true });
    res.headers.append('set-cookie', `${ADMIN_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
    return res;
  }

  // POST /admin/api/switch {site_id} — Pass 8: switch the Mini App to
  // another workspace of the SAME Telegram account (their own business, or
  // a premium team they joined). Identity comes from the signed session
  // cookie; the target role is RE-VERIFIED from D1 at switch time — the
  // same assertions the initData login makes, so switching grants nothing
  // Telegram itself wouldn't grant. Passing the user's OWN business site id
  // (or an omitted site_id) switches to owner mode; any other site must be
  // a live premium membership or the switch is refused (one 403 for both
  // "no such team" and "removed member" — no existence oracle).
  if (head === 'switch' && method === 'POST') {
    const s = await requireAdmin(request, env);
    const body = (await request.json().catch(() => null)) as { site_id?: string | null } | null;
    const target = (body?.site_id ?? '') || null;
    const workspaces = await workspacesFor(env, s.tgUserId);

    const own = workspaces.find((w) => w.kind === 'owner');
    if (target === null || (own && target === own.site_id)) {
      if (!own) {
        throw new ApiError(403, 'forbidden', 'This account does not own a business — you can register one at /register/');
      }
      const res = jsonOk({
        role: 'owner',
        site_id: own.site_id,
        business_name: own.business_name,
        workspaces,
      });
      res.headers.append('set-cookie', await issueAdminCookie(env, s.tgUserId));
      return res;
    }

    const ws = workspaces.find((w) => w.site_id === target && w.kind === 'member');
    if (!ws) {
      throw new ApiError(403, 'forbidden', 'You are not a member of that business — ask the owner for a team invite');
    }
    const res = jsonOk({
      role: 'member',
      site_id: ws.site_id,
      business_name: ws.business_name,
      member_name: ws.member_name ?? 'member',
      workspaces,
    });
    res.headers.append('set-cookie', await issueMemberCookie(env, s.tgUserId, ws.site_id));
    return res;
  }

  // ---- everything below requires the admin session ----

  // POST /admin/api/sites {bot_token?} — wizard step a
  // No bot_token → shared-bot site (the deployment bot serves it; the owner
  // just presses Start). With bot_token → bring-your-own-bot site.
  if (head === 'sites' && method === 'POST') {
    const tgUserId = await requireOwner(request, env);
    const body = (await request.json().catch(() => null)) as { bot_token?: string } | null;
    const botToken = body?.bot_token ?? '';
    const shared = !botToken;
    if (!shared && !BOT_TOKEN_RE.test(botToken)) throw new ApiError(400, 'bad_request', 'token format is 123456789:AAAA…');

    // quota: max_sites default 3
    await env.DB.prepare(
      `INSERT INTO owner_quotas (telegram_user_id) VALUES (?) ON CONFLICT(telegram_user_id) DO NOTHING`,
    )
      .bind(tgUserId)
      .run();
    const quota = await env.DB.prepare(`SELECT max_sites FROM owner_quotas WHERE telegram_user_id = ?`)
      .bind(tgUserId)
      .first<{ max_sites: number }>();
    const count = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM sites WHERE owner_telegram_user_id = ?`,
    )
      .bind(tgUserId)
      .first<{ c: number }>();
    if ((count?.c ?? 0) >= (quota?.max_sites ?? 3)) {
      throw new ApiError(403, 'quota_exceeded', 'site limit reached');
    }

    let username: string | null = null;
    if (!shared) {
      username = await getBotUsername(botToken);
      if (!username) throw new ApiError(400, 'bad_request', 'Telegram rejected that token');
    }

    const id = newId();
    const siteKey = newSiteKey();
    const envelope = shared ? null : await sealSecret(env.MASTER_SECRET, botToken);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO sites (id, owner_telegram_user_id, site_key, telegram_bot_token, is_shared, is_active, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`,
      ).bind(id, tgUserId, siteKey, envelope, shared ? 1 : 0, nowIso()),
      env.DB.prepare(
        `INSERT INTO site_configs (site_id) VALUES (?)`,
      ).bind(id),
    ]);
    return jsonOk({
      site_id: id,
      site_key: siteKey,
      shared,
      bot: username ? `@${username}` : null,
      token_preview: shared ? null : redactToken(botToken),
    });
  }

  // POST /admin/api/sites/:id/verify-webhook — wizard step b
  // Shared sites: NO per-site webhook — the deployment bot's single shared
  // webhook carries every tenant, keyed by chat id. The claim link targets
  // the shared bot with the site key as the /start payload.
  if (head === 'sites' && parts[1] && parts[2] === 'verify-webhook' && method === 'POST') {
    const site = await requireOwnedSiteOwner(request, env, parts[1]!);
    const startToken = (crypto.randomUUID() + crypto.randomUUID()).replace(/-/g, '').slice(0, 26);

    if (site.is_shared) {
      const username = await getBotUsername(env.AUTH_BOT_TOKEN);
      await env.DB.prepare(
        `UPDATE sites SET start_token = ?, start_token_expires_at = ? WHERE id = ?`,
      )
        .bind(startToken, new Date(Date.now() + 15 * 60 * 1000).toISOString(), site.id)
        .run();
      return jsonOk({
        shared: true,
        start_token: startToken,
        deep_link: `https://t.me/${username}?start=${site.site_key}`,
        site_key: site.site_key,
        bot: username ? `@${username}` : null,
      });
    }

    const token = await openSecret(env.MASTER_SECRET, site.telegram_bot_token!);
    const secret = Array.from(crypto.getRandomValues(new Uint8Array(24)), (x) => x.toString(16).padStart(2, '0')).join('');
    const host2 = env.WORKER_HOST ?? new URL(request.url).origin;
    const r = await setWebhookWithSecret(token, host2, site.site_key, secret);
    if (!r.ok) throw new ApiError(400, 'bad_request', r.description ?? 'setWebhook failed');
    await env.DB.prepare(
      `UPDATE sites SET webhook_secret = ?, start_token = ?, start_token_expires_at = ? WHERE id = ?`,
    )
      .bind(secret, startToken, new Date(Date.now() + 15 * 60 * 1000).toISOString(), site.id)
      .run();
    const username = await getBotUsername(token);
    return jsonOk({
      start_token: startToken,
      deep_link: `https://t.me/${username}?start=${startToken}`,
      bot: username ? `@${username}` : null,
    });
  }

  // PATCH /admin/api/sites/:id/config — wizard step c + customizer
  if (head === 'sites' && parts[1] && parts[2] === 'config' && method === 'PATCH') {
    const site = await requireOwnedSiteOwner(request, env, parts[1]!);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) throw new ApiError(400, 'bad_request', 'bad body');
    const cur = await lookupConfig(env, site.id);
    const greeting = typeof body.greeting === 'string' ? body.greeting.slice(0, 200) : cur.greeting;
    const accent = typeof body.accent_color === 'string' && /^#[0-9A-Fa-f]{6}$/.test(body.accent_color) ? body.accent_color : cur.accent_color;
    const position = body.position === 'bottom-left' || body.position === 'bottom-right' ? body.position : cur.position;
    const offline = typeof body.offline_hours === 'string' && /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(body.offline_hours) ? body.offline_hours : body.offline_hours === null ? null : cur.offline_hours;
    const isActive = typeof body.is_active === 'boolean' ? (body.is_active ? 1 : 0) : site.is_active;
    const domain = typeof body.domain === 'string' ? body.domain.slice(0, 200) : site.domain;
    // Pass 23: hide_branding is PREMIUM-only — a free site's config write can
    // never turn it on (the widget footer "Supported by Standby.im" is the
    // honest Free-plan trade).
    let hideBranding = cur.hide_branding ?? 0;
    if (typeof body.hide_branding === 'boolean') {
      const plan = await env.DB.prepare(`SELECT plan FROM accounts WHERE site_id = ?`).bind(site.id).first<{ plan: string }>();
      hideBranding = body.hide_branding && plan?.plan === 'premium' ? 1 : 0;
    }

    await env.DB.batch([
      env.DB.prepare(
        `UPDATE site_configs SET greeting = ?, accent_color = ?, position = ?, offline_hours = ?, is_active = ?, hide_branding = ? WHERE site_id = ?`,
      ).bind(greeting, accent, position, offline, isActive, hideBranding, site.id),
      env.DB.prepare(`UPDATE sites SET domain = ?, is_active = ? WHERE id = ?`).bind(domain, isActive, site.id),
    ]);
    return jsonOk({ site_key: site.site_key, snippet: snippetFor(site.site_key, host(env, request)) });
  }

  // GET /admin/api/wizard/status?site=...
  if (head === 'wizard' && parts[1] === 'status' && method === 'GET') {
    const site = await requireOwnedSiteOwner(request, env, url.searchParams.get('site') ?? '');
    return jsonOk({
      claimed: site.owner_chat_id !== null,
      bot: site.owner_chat_id !== null ? 'connected' : 'waiting',
      snippet: site.owner_chat_id !== null ? snippetFor(site.site_key, host(env, request)) : null,
    });
  }

  // GET /admin/api/sites — list
  if (head === 'sites' && !parts[1] && method === 'GET') {
    const tgUserId = await requireOwner(request, env);
    const rows = await env.DB.prepare(
      `SELECT id, site_key, domain, is_active, created_at, owner_chat_id,
        (SELECT COUNT(*) FROM chat_messages m WHERE m.site_id = sites.id AND m.created_at >= datetime('now', '-7 day')) AS week_count
       FROM sites WHERE owner_telegram_user_id = ? ORDER BY created_at DESC`,
    )
      .bind(tgUserId)
      .all();
    return jsonOk({ sites: rows.results });
  }

  // PATCH /admin/api/sites/:id/toggle — active toggle
  if (head === 'sites' && parts[1] && parts[2] === 'toggle' && method === 'PATCH') {
    const site = await requireOwnedSiteOwner(request, env, parts[1]!);
    const next = site.is_active ? 0 : 1;
    await env.DB.batch([
      env.DB.prepare(`UPDATE sites SET is_active = ? WHERE id = ?`).bind(next, site.id),
      env.DB.prepare(`UPDATE site_configs SET is_active = ? WHERE site_id = ?`).bind(next, site.id),
    ]);
    return jsonOk({ is_active: next });
  }

  // POST /admin/api/sites/:id/reset-connection — rotate webhook_secret + re-register
  if (head === 'sites' && parts[1] && parts[2] === 'reset-connection' && method === 'POST') {
    const site = await requireOwnedSiteOwner(request, env, parts[1]!);
    const token = await openSecret(env.MASTER_SECRET, site.telegram_bot_token!);
    const secret = Array.from(crypto.getRandomValues(new Uint8Array(24)), (x) => x.toString(16).padStart(2, '0')).join('');
    const r = await setWebhookWithSecret(token, host(env, request), site.site_key, secret);
    if (!r.ok) throw new ApiError(400, 'bad_request', r.description ?? 'setWebhook failed');
    await env.DB.prepare(`UPDATE sites SET webhook_secret = ? WHERE id = ?`).bind(secret, site.id).run();
    return jsonOk({ reset: true });
  }

  // DELETE /admin/api/sites/:id — full clean removal
  if (head === 'sites' && parts[1] && method === 'DELETE') {
    const site = await requireOwnedSiteOwner(request, env, parts[1]!);
    const token = await openSecret(env.MASTER_SECRET, site.telegram_bot_token!);
    await deleteWebhook(token).catch(() => undefined);
    await env.DB.prepare(`DELETE FROM sites WHERE id = ?`).bind(site.id).run(); // cascades
    return jsonOk({ deleted: true });
  }

  // GET /admin/api/customers?site_id&q=&page=
  if (head === 'customers' && !parts[1] && method === 'GET') {
    const tgUserId = await requireAdmin(request, env);
    const siteId = url.searchParams.get('site_id') ?? '';
    await requireOwnedSite(request, env, siteId);
    const q = `%${(url.searchParams.get('q') ?? '').replace(/[%_]/g, '')}%`;
    const page = Math.max(1, Number(url.searchParams.get('page') ?? 1));
    const limit = 20;
    const rows = await env.DB.prepare(
      `SELECT v.id, v.display_name, v.email, v.phone, v.first_seen, v.last_active,
        (SELECT COUNT(*) FROM chat_messages m JOIN sessions s ON s.id = m.session_id
          WHERE s.visitor_id = v.id) AS total_messages,
        (SELECT s2.page_url FROM sessions s2 WHERE s2.visitor_id = v.id
          ORDER BY s2.last_message_at DESC LIMIT 1) AS last_page
       FROM visitors v
       WHERE v.site_id = ? AND (? = '%%' OR v.display_name LIKE ?)
       ORDER BY v.last_active DESC LIMIT ? OFFSET ?`,
    )
      .bind(siteId, q, q, limit, (page - 1) * limit)
      .all();
    const total = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM visitors v WHERE v.site_id = ? AND (? = '%%' OR v.display_name LIKE ?)`,
    )
      .bind(siteId, q, q)
      .first<{ c: number }>();
    return jsonOk({ customers: rows.results, total: total?.c ?? 0, page });
  }

  // GET /admin/api/customers.csv?site_id — streamed, server-paged at 2,000 rows
  if (head === 'customers.csv' && method === 'GET') {
    const siteId = url.searchParams.get('site_id') ?? '';
    await requireOwnedSiteOwner(request, env, siteId);
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller: ReadableStreamDefaultController<Uint8Array>) {
        controller.enqueue(encoder.encode('id,display_name,email,phone,first_seen,last_active,total_messages\n'));
        let offset = 0;
        for (;;) {
          const rows = await env.DB.prepare(
            `SELECT v.id, COALESCE(v.display_name, '') AS display_name,
              COALESCE(v.email, '') AS email, COALESCE(v.phone, '') AS phone,
              v.first_seen, v.last_active,
              (SELECT COUNT(*) FROM chat_messages m JOIN sessions s ON s.id = m.session_id
                WHERE s.visitor_id = v.id) AS total_messages
             FROM visitors v WHERE v.site_id = ? ORDER BY v.last_active DESC LIMIT 2000 OFFSET ?`,
          )
            .bind(siteId, offset)
            .all();
          for (const r of rows.results) {
            const rr = r as Record<string, unknown>;
            const line = [rr.id, rr.display_name, rr.email, rr.phone, rr.first_seen, rr.last_active, rr.total_messages]
              .map((f) => `"${String(f ?? '').replace(/"/g, '""')}"`)
              .join(',');
            controller.enqueue(encoder.encode(line + '\n'));
          }
          if (rows.results.length < 2000) break;
          offset += 2000;
        }
        controller.close();
      },
    });
    return new Response(stream, {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="standby-customers.csv"`,
      },
    });
  }

  // GET /admin/api/customers/:id/sessions
  if (head === 'customers' && parts[1] && parts[2] === 'sessions' && method === 'GET') {
    await requireAdmin(request, env);
    const visitor = await env.DB.prepare(`SELECT site_id FROM visitors WHERE id = ?`)
      .bind(parts[1]!)
      .first<{ site_id: string }>();
    if (!visitor) throw new ApiError(404, 'not_found', 'no such visitor');
    await requireOwnedSite(request, env, visitor.site_id);
    const rows = await env.DB.prepare(
      `SELECT * FROM sessions WHERE visitor_id = ? ORDER BY created_at DESC LIMIT 100`,
    )
      .bind(parts[1]!)
      .all();
    return jsonOk({ sessions: rows.results });
  }

  // GET /admin/api/sessions?site_id&page= — conversation list
  if (head === 'sessions' && !parts[1] && method === 'GET') {
    const siteId = url.searchParams.get('site_id') ?? '';
    await requireOwnedSite(request, env, siteId);
    const page = Math.max(1, Number(url.searchParams.get('page') ?? 1));
    const rows = await env.DB.prepare(
      `SELECT s.*, COALESCE(v.display_name, 'Visitor') AS visitor_name,
        (SELECT COUNT(*) FROM chat_messages m WHERE m.session_id = s.id) AS message_count,
        (SELECT MAX(created_at) FROM chat_messages m WHERE m.session_id = s.id) AS last_activity
       FROM sessions s JOIN visitors v ON v.id = s.visitor_id
       WHERE s.site_id = ? ORDER BY last_activity DESC LIMIT 20 OFFSET ?`,
    )
      .bind(siteId, (page - 1) * 20)
      .all();
    return jsonOk({ sessions: rows.results, page });
  }

  // GET /admin/api/sessions/:id/messages
  if (head === 'sessions' && parts[1] && parts[2] === 'messages' && method === 'GET') {
    await requireAdmin(request, env);
    const sess = await env.DB.prepare(`SELECT * FROM sessions WHERE id = ?`)
      .bind(parts[1]!)
      .first<SessionRow>();
    if (!sess) throw new ApiError(404, 'not_found', 'no such session');
    await requireOwnedSite(request, env, sess.site_id);
    const rows = await env.DB.prepare(
      `SELECT * FROM chat_messages WHERE session_id = ? ORDER BY created_at ASC, id ASC LIMIT 500`,
    )
      .bind(sess.id)
      .all<ChatMessageRow>();
    const v = await env.DB.prepare(`SELECT * FROM visitors WHERE id = ?`).bind(sess.visitor_id).first<VisitorRow>();
    return jsonOk({ messages: rows.results, session: sess, visitor: v });
  }

  // POST /admin/api/sessions/:id/reply — dashboard reply (first-class).
  // A MEMBER session replies with via_member attribution, exactly like a
  // member's Telegram reply.
  if (head === 'sessions' && parts[1] && parts[2] === 'reply' && method === 'POST') {
    const session = await requireAdmin(request, env);
    const sess = await env.DB.prepare(`SELECT * FROM sessions WHERE id = ?`)
      .bind(parts[1]!)
      .first<SessionRow>();
    if (!sess) throw new ApiError(404, 'not_found', 'no such session');
    const site = await requireOwnedSite(request, env, sess.site_id);
    const body = (await request.json().catch(() => null)) as { text?: string } | null;
    const text = (body?.text ?? '').trim();
    if (!text) throw new ApiError(400, 'bad_request', 'text required');

    let viaMember: string | null = null;
    if (session.role === 'member') {
      const member = await env.DB.prepare(
        `SELECT display_name FROM team_members WHERE site_id = ? AND telegram_user_id = ?`,
      )
        .bind(site.id, session.tgUserId)
        .first<{ display_name: string | null }>();
      viaMember = member?.display_name ?? 'member';
    }

    const id = newId();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO chat_messages (id, site_id, session_id, role, text, telegram_message_id, delivery_status, via_member, created_at)
         VALUES (?, ?, ?, 'owner', ?, NULL, 'read', ?, ?)`,
      ).bind(id, site.id, sess.id, text, viaMember, nowIso()),
      env.DB.prepare(`UPDATE sessions SET last_message_at = ? WHERE id = ?`).bind(nowIso(), sess.id),
    ]);
    // Same fan-out path as the Telegram reply router.
    const stub = env.SESSION_ROOM.get(env.SESSION_ROOM.idFromName(sess.id)) as unknown as OwnerPusher;
    await stub.pushOwnerMessage(text, id, null).catch(() => undefined);
    return jsonOk({ message_id: id, via_member: viaMember });
  }

  // GET /admin/api/report?site_id=&days=14 — daily rollup + live totals
  // (Mini App report view + dashboard; days capped 7…90). Pass 22: plan +
  // today's usage. Pass 23: retention windows (B5 — "History kept: 15 days
  // (photos 7 days)" / "365 days"), the monthly-report setting, chat
  // ratings and the storage accounting field.
  if (head === 'report' && method === 'GET') {
    const site = await requireOwnedSite(request, env, url.searchParams.get('site_id') ?? '');
    const days = Math.min(90, Math.max(7, Number(url.searchParams.get('days') ?? 14) || 14));
    const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    const daily = await env.DB.prepare(
      `SELECT day, inbound, outbound, replies FROM message_stats WHERE site_id = ? AND day >= ? ORDER BY day ASC`,
    )
      .bind(site.id, since)
      .all<{ day: string; inbound: number; outbound: number; replies: number }>();
    const day0 = `${nowIso().slice(0, 10)}T00:00:00`;
    const totals = await env.DB.prepare(
      `SELECT
        (SELECT COUNT(*) FROM sessions WHERE site_id = ?) AS total_chats,
        (SELECT COUNT(*) FROM chat_messages WHERE site_id = ?) AS total_messages,
        (SELECT COUNT(*) FROM chat_messages WHERE site_id = ? AND role = 'owner') AS total_replies,
        (SELECT COUNT(*) FROM visitors WHERE site_id = ?) AS total_customers,
        (SELECT COUNT(*) FROM chat_messages WHERE site_id = ? AND created_at >= ? AND role = 'visitor') AS messages_today,
        (SELECT COALESCE(AVG(rating), 0) FROM chat_ratings WHERE site_id = ?) AS rating_avg,
        (SELECT COUNT(*) FROM chat_ratings WHERE site_id = ?) AS rating_count`,
    )
      .bind(site.id, site.id, site.id, site.id, site.id, day0, site.id, site.id)
      .first<{ total_chats: number; total_messages: number; total_replies: number; total_customers: number; messages_today: number; rating_avg: number; rating_count: number }>();
    const { plan, limit } = await dailyLimitFor(env, site);
    const features = await featuresForSite(env, site.id);
    const acct = await env.DB.prepare(
      `SELECT report_enabled, report_now_at, user_id FROM accounts WHERE site_id = ?`,
    )
      .bind(site.id)
      .first<{ report_enabled: number; report_now_at: string | null; user_id: string | null }>();
    const storage = await env.DB.prepare(
      `SELECT COALESCE(SUM(media_bytes), 0) AS b FROM site_storage WHERE site_id = ?`,
    )
      .bind(site.id)
      .first<{ b: number }>();
    return jsonOk({
      daily: daily.results,
      totals: totals ?? { total_chats: 0, total_messages: 0, total_replies: 0, total_customers: 0, messages_today: 0, rating_avg: 0, rating_count: 0 },
      plan,
      daily_limit: plan === 'premium' ? null : limit, // premium shows Unlimited
      daily_reset: '00:00 UTC',
      // B5 — retention, straight from the plan features (grace-aware):
      retention_days: features.retentionDays,
      photo_retention_days: features.photoRetentionDays,
      monthly_report: features.monthlyReport,
      report_enabled: acct?.report_enabled === 1,
      report_now_at: acct?.report_now_at ?? null,
      user_id: acct?.user_id ?? null,
      storage_bytes: storage?.b ?? 0,
      rating_avg: totals?.rating_avg ?? 0,
      rating_count: totals?.rating_count ?? 0,
    });
  }

  // POST /admin/api/settings/report?site_id= {enabled:boolean} — the owner's
  // "Monthly report in Telegram" toggle (C3). Owner-only. Toggling ON needs
  // Premium (the report is the perk); toggling OFF is always allowed.
  if (head === 'settings' && parts[1] === 'report' && method === 'POST') {
    const site = await requireOwnedSiteOwner(request, env, url.searchParams.get('site_id') ?? '');
    const body = (await request.json().catch(() => null)) as { enabled?: boolean } | null;
    if (!body || typeof body.enabled !== 'boolean') throw new ApiError(400, 'bad_request', 'enabled:boolean required');
    if (body.enabled) {
      const plan = await planForSite(env, site.id);
      if (plan !== 'premium') throw new ApiError(403, 'feature_unavailable', 'monthly reports are a premium feature');
    }
    await env.DB.prepare(`UPDATE accounts SET report_enabled = ? WHERE site_id = ?`)
      .bind(body.enabled ? 1 : 0, site.id)
      .run();
    return jsonOk({ enabled: body.enabled });
  }

  // POST /admin/api/report/send-now?site_id= — "Send last month's report
  // now" (C3): the SAME pipeline as the monthly run, once per 24 h per site,
  // Premium only (free → 403). The job runs on the next cron ticks.
  if (head === 'report' && parts[1] === 'send-now' && method === 'POST') {
    const site = await requireOwnedSiteOwner(request, env, url.searchParams.get('site_id') ?? '');
    const plan = await planForSite(env, site.id);
    if (plan !== 'premium') throw new ApiError(403, 'feature_unavailable', 'monthly reports are a premium feature');
    const acct = await env.DB.prepare(
      `SELECT id, user_id, business_name, plan, telegram_chat_id, report_now_at FROM accounts WHERE site_id = ?`,
    )
      .bind(site.id)
      .first<{ id: string; user_id: string; business_name: string; plan: string; telegram_chat_id: number | null; report_now_at: string | null }>();
    if (!acct) throw new ApiError(404, 'not_found', 'no account');
    if (acct.report_now_at && Date.now() - Date.parse(acct.report_now_at) < 24 * 3600 * 1000) {
      const nextAt = new Date(Date.parse(acct.report_now_at) + 24 * 3600 * 1000).toISOString().slice(11, 16);
      throw new ApiError(429, 'rate_limited', `a report was already requested today — try again after ${nextAt} UTC`);
    }
    const month = await enqueueReportNow(env, site.id);
    await env.DB.prepare(`UPDATE accounts SET report_now_at = ? WHERE id = ?`).bind(nowIso(), acct.id).run();
    return jsonOk({ queued: true, month });
  }

  // ---- team answering (premium) ----
  // One business, multiple operators. Free plan: one owner chat only.
  // Members may READ the roster (they see the Team tab read-only); every
  // management action below is owner-only.

  // GET /admin/api/team?site_id= — members + live invite + plan
  if (head === 'team' && !parts[1] && method === 'GET') {
    const session = await requireAdmin(request, env);
    const site = await requireOwnedSite(request, env, url.searchParams.get('site_id') ?? '');
    const isMember = session.role === 'member';
    const acct = await env.DB.prepare(`SELECT plan, business_name FROM accounts WHERE site_id = ?`)
      .bind(site.id)
      .first<{ plan: string; business_name: string }>();
    const members = await env.DB.prepare(
      `SELECT id, display_name, telegram_user_id, joined_at FROM team_members
       WHERE site_id = ? ORDER BY joined_at ASC`,
    )
      .bind(site.id)
      .all();
    const ownerHandle = site.owner_telegram_user_id
      ? (await env.DB.prepare(`SELECT handle FROM admin_users WHERE telegram_user_id = ?`)
          .bind(site.owner_telegram_user_id)
          .first<{ handle: string }>())?.handle ?? null
      : null;
    const inviteRow = await env.DB.prepare(
      `SELECT code, expires_at, used_at FROM team_invites WHERE site_id = ?`,
    )
      .bind(site.id)
      .first<{ code: string; expires_at: string; used_at: string | null }>();
    let invite: { code: string; expires_at: string; deep_link: string | null } | null = null;
    if (inviteRow && !inviteRow.used_at && Date.parse(inviteRow.expires_at) >= Date.now()) {
      const username = await getBotUsername(env.AUTH_BOT_TOKEN);
      invite = {
        code: inviteRow.code,
        expires_at: inviteRow.expires_at,
        deep_link: username ? `https://t.me/${username}?start=${inviteRow.code}` : null,
      };
    }
    // A member never sees the live invite code — only the owner can hand it
    // out (a member leaking it could burn the owner's single-use invite).
    if (isMember) invite = null;
    return jsonOk({
      plan: acct?.plan ?? 'free',
      owner: { handle: ownerHandle },
      members: members.results,
      invite,
      member_limit: MAX_TEAM_MEMBERS,
      role: isMember ? 'member' : 'owner',
    });
  }

  // POST /admin/api/team/invite?site_id= — issue (or replace) the invite
  if (head === 'team' && parts[1] === 'invite' && method === 'POST') {
    const site = await requireOwnedSiteOwner(request, env, url.searchParams.get('site_id') ?? '');
    const acct = await env.DB.prepare(`SELECT plan FROM accounts WHERE site_id = ?`)
      .bind(site.id)
      .first<{ plan: string }>();
    if (!acct || acct.plan !== 'premium') {
      throw new ApiError(403, 'quota_exceeded', 'Team answering is a premium feature — multiple people answering one bot. Upgrade to add team members.');
    }
    const count = await env.DB.prepare(`SELECT COUNT(*) AS c FROM team_members WHERE site_id = ?`)
      .bind(site.id)
      .first<{ c: number }>();
    if ((count?.c ?? 0) >= MAX_TEAM_MEMBERS) {
      throw new ApiError(403, 'quota_exceeded', `Team is full (owner + ${MAX_TEAM_MEMBERS} members) — remove one first`);
    }

    let code = newTeamInviteCode();
    for (let i = 0; i < 5; i++) {
      const clash = await env.DB.prepare(`SELECT 1 AS x FROM team_invites WHERE code = ?`).bind(code).first();
      if (!clash) break;
      code = newTeamInviteCode();
    }
    const expiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    await env.DB.prepare(
      `INSERT INTO team_invites (site_id, code, created_at, expires_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(site_id) DO UPDATE SET code = excluded.code, created_at = excluded.created_at,
         expires_at = excluded.expires_at, used_at = NULL`,
    )
      .bind(site.id, code, nowIso(), expiresAt)
      .run();
    const username = await getBotUsername(env.AUTH_BOT_TOKEN);
    return jsonOk({ code, expires_at: expiresAt, deep_link: username ? `https://t.me/${username}?start=${code}` : null });
  }

  // DELETE /admin/api/team/invite?site_id= — revoke the live invite
  if (head === 'team' && parts[1] === 'invite' && method === 'DELETE') {
    const site = await requireOwnedSiteOwner(request, env, url.searchParams.get('site_id') ?? '');
    await env.DB.prepare(`DELETE FROM team_invites WHERE site_id = ?`).bind(site.id).run();
    return jsonOk({ revoked: true });
  }

  // DELETE /admin/api/team/:memberId?site_id= — remove a member
  if (head === 'team' && parts[1] && method === 'DELETE') {
    const site = await requireOwnedSiteOwner(request, env, url.searchParams.get('site_id') ?? '');
    const r = await env.DB.prepare(`DELETE FROM team_members WHERE id = ? AND site_id = ?`)
      .bind(parts[1]!, site.id)
      .run();
    return jsonOk({ removed: (r.meta?.changes ?? 0) > 0 });
  }

  // ---- self-serve account actions (Pass 9) ----
  // Both act on the CURRENT workspace's registered account: ownership is
  // re-verified through requireOwnedSiteOwner, so a member session (or a
  // stranger naming another site) never gets past the gate.

  // POST /admin/api/password {site_id, current_password, new_password} —
  // change the Mini App password. The current password must be typed again:
  // a borrowed laptop is not enough.
  if (head === 'password' && method === 'POST') {
    const body = (await request.json().catch(() => null)) as
      | { site_id?: string; current_password?: string; new_password?: string }
      | null;
    const site = await requireOwnedSiteOwner(request, env, body?.site_id ?? '');

    // Brute-force guard on the CURRENT password (PBKDF2 is slow already;
    // the DO window keeps it bounded anyway).
    const ip = request.headers.get('cf-connecting-ip') ?? '0.0.0.0';
    const ipKey = await ipHash(env.IP_PEPPER, ip);
    const guard = env.IP_GUARD.get(env.IP_GUARD.idFromName(`pwchange:${ipKey}`)) as unknown as RateLimiter;
    const rl = await checkLimits(guard, 'pwchange', [{ limit: 5, windowMs: 10 * 60_000 }]);
    if (!rl.allowed) throw new ApiError(429, 'rate_limited', 'Too many attempts; wait 10 minutes', rl.retryAfterMs);

    const current = body?.current_password ?? '';
    const next = body?.new_password ?? '';
    if (next.length < 8 || next.length > 200) throw new ApiError(400, 'bad_request', 'password must be at least 8 characters');
    const acct = await env.DB.prepare(`SELECT id, user_id, password_hash FROM accounts WHERE site_id = ?`)
      .bind(site.id)
      .first<{ id: string; user_id: string; password_hash: string }>();
    if (!acct) throw new ApiError(404, 'not_found', 'no registered account for this site');
    if (!(await verifyPassword(current, acct.password_hash))) {
      throw new ApiError(400, 'bad_request', 'current password is wrong');
    }
    const passwordHash = await hashPassword(next);
    await env.DB.batch([
      env.DB.prepare(`UPDATE accounts SET password_hash = ? WHERE id = ?`).bind(passwordHash, acct.id),
      // Any outstanding reset code is now moot — drop it.
      env.DB.prepare(`DELETE FROM password_resets WHERE user_id = ?`).bind(acct.user_id),
    ]);
    return jsonOk({ changed: true });
  }

  // ---- typing presence (Pass 20) ----
  // POST /admin/api/typing {site_id, session_id} — an owner or team member
  // is composing a reply in the Mini App. Broadcasts an ephemeral 'typing'
  // frame to that session's live widget sockets: the visitor sees the
  // three-dot indicator while the answer is being written. Zero D1 writes
  // (the frame never lands in the event log); the ONE DO call both
  // rate-limits (30/min — the Mini App client throttles to ~1 req / 1.5 s)
  // and broadcasts. Sessions are verified: a session id that doesn't belong
  // to this site gets the same 404 as everything else — never an oracle.
  if (head === 'typing' && method === 'POST') {
    const body = (await request.json().catch(() => null)) as { site_id?: string; session_id?: string } | null;
    const site = await requireOwnedSite(request, env, body?.site_id ?? '');
    const sessionId = body?.session_id ?? '';
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(sessionId)) throw new ApiError(400, 'bad_request', 'bad session id');

    const sess = await env.DB.prepare(`SELECT id FROM sessions WHERE id = ? AND site_id = ?`)
      .bind(sessionId, site.id)
      .first<{ id: string }>();
    if (!sess) throw new ApiError(404, 'not_found', 'no such session');

    const room = env.SESSION_ROOM.get(env.SESSION_ROOM.idFromName(sessionId)) as unknown as RoomApi;
    const rl = await room.rateLimit('typing', 30, 60_000);
    if (!rl.allowed) return jsonOk({ typing: false, throttled: true }); // presence is best-effort
    await room.pushTyping();
    return jsonOk({ typing: true });
  }

  // POST /admin/api/redeem {site_id, code} — premium upgrade with an
  // operator-minted code (scripts/mint-premium.mjs). Self-serve: no operator
  // in the loop, and no payment provider yet — the redemption path stays the
  // same when one lands. Owner-only; one code = one business, once.
  if (head === 'redeem' && method === 'POST') {
    const body = (await request.json().catch(() => null)) as { site_id?: string; code?: string } | null;
    const site = await requireOwnedSiteOwner(request, env, body?.site_id ?? '');
    const code = (body?.code ?? '').trim().toLowerCase();
    if (!PREMIUM_CODE_RE.test(code)) throw new ApiError(400, 'bad_request', 'code must look like pm-xxxxxxxxx');

    const acct = await env.DB.prepare(`SELECT id, user_id, plan FROM accounts WHERE site_id = ?`)
      .bind(site.id)
      .first<{ id: string; user_id: string; plan: string }>();
    if (!acct) throw new ApiError(404, 'not_found', 'premium applies to a registered business');
    if (acct.plan === 'premium') throw new ApiError(400, 'bad_request', 'this business is already premium');

    const row = await env.DB.prepare(`SELECT redeemed_at, revoked_at FROM premium_codes WHERE code = ?`)
      .bind(code)
      .first<{ redeemed_at: string | null; revoked_at: string | null }>();
    const invalid = (): ApiError => new ApiError(404, 'not_found', 'invalid or already-used code');
    if (!row || row.redeemed_at || row.revoked_at) throw invalid();

    // Conditional consume: two businesses racing the same code → one winner.
    const used = await env.DB.prepare(
      `UPDATE premium_codes SET redeemed_at = ?, redeemed_by = ?
       WHERE code = ? AND redeemed_at IS NULL AND revoked_at IS NULL`,
    )
      .bind(nowIso(), acct.user_id, code)
      .run();
    if ((used.meta?.changes ?? 0) === 0) throw invalid();
    await env.DB.prepare(`UPDATE accounts SET plan = 'premium' WHERE id = ?`).bind(acct.id).run();
    return jsonOk({ plan: 'premium' });
  }

  // ---- outbox visibility & one-click replay (Pass 7) ----
  // The blueprint's reliability state machine: a parked notification (12
  // failed attempts ≈ 24 h) is never silently dropped — it is counted on a
  // dashboard card with its reason, and the owner can replay it with one
  // tap. The visitor's message is durable in chat_messages the whole time;
  // only the notification is retried. OWNER-ONLY (management surface, same
  // rule as team invite/rotate): members answer chats, delivery health is
  // the owner's concern.

  // GET /admin/api/outbox?site_id= — pending notifications with reasons
  if (head === 'outbox' && !parts[1] && method === 'GET') {
    const site = await requireOwnedSiteOwner(request, env, url.searchParams.get('site_id') ?? '');
    const counts = await env.DB.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN attempts >= ? THEN 1 ELSE 0 END) AS parked,
              SUM(CASE WHEN attempts < ? THEN 1 ELSE 0 END) AS retrying
       FROM pending_notifications WHERE site_id = ?`,
    )
      .bind(MAX_ATTEMPTS, MAX_ATTEMPTS, site.id)
      .first<{ total: number | null; parked: number | null; retrying: number | null }>();
    const rows = await env.DB.prepare(
      `SELECT p.id, p.attempts, p.next_attempt_at, p.last_error, p.created_at, p.member_chat_id,
              CASE WHEN m.media_id IS NOT NULL THEN '📷 ' ELSE '' END
                || substr(m.text, 1, 80) AS snippet,
              v.display_name AS visitor_name,
              tm.display_name AS member_name
       FROM pending_notifications p
       LEFT JOIN chat_messages m ON m.id = p.chat_message_id
       LEFT JOIN sessions s ON s.id = p.session_id
       LEFT JOIN visitors v ON v.id = s.visitor_id
       LEFT JOIN team_members tm ON tm.site_id = p.site_id AND tm.telegram_chat_id = p.member_chat_id
       WHERE p.site_id = ?
       ORDER BY p.created_at ASC
       LIMIT 50`,
    )
      .bind(site.id)
      .all<{
        id: string; attempts: number; next_attempt_at: string; last_error: string | null; created_at: string;
        member_chat_id: number | null; snippet: string | null; visitor_name: string | null; member_name: string | null;
      }>();
    return jsonOk({
      counts: {
        total: counts?.total ?? 0,
        parked: counts?.parked ?? 0,
        retrying: counts?.retrying ?? 0,
      },
      pending: rows.results.map((r) => ({
        id: r.id,
        visitor_name: r.visitor_name ?? 'Visitor',
        snippet: r.snippet ?? '',
        attempts: r.attempts,
        parked: r.attempts >= MAX_ATTEMPTS,
        last_error: r.last_error,
        next_attempt_at: r.next_attempt_at,
        created_at: r.created_at,
        target: r.member_chat_id === null ? 'owner' : (r.member_name ?? 'team member'),
      })),
    });
  }

  // POST /admin/api/outbox/:id/replay?site_id= — one-click replay: run ONE
  // delivery attempt NOW through the same engine the cron drain uses. On
  // success the row clears and the anchor is stored; on failure the row
  // keeps its backoff/parked state with the fresh reason (the owner sees
  // exactly why it still isn't going out).
  if (head === 'outbox' && parts[1] && parts[2] === 'replay' && method === 'POST') {
    const site = await requireOwnedSiteOwner(request, env, url.searchParams.get('site_id') ?? '');
    const row = await env.DB.prepare(
      `SELECT p.*, s.telegram_bot_token, s.is_shared, s.owner_chat_id
       FROM pending_notifications p JOIN sites s ON s.id = p.site_id
       WHERE p.id = ?`,
    )
      .bind(parts[1])
      .first<PendingRowWithSite>();
    if (!row || row.site_id !== site.id) throw new ApiError(404, 'not_found', 'no such notification');
    await attemptPendingRow(env, row);
    const after = await env.DB.prepare(
      `SELECT attempts, last_error FROM pending_notifications WHERE id = ?`,
    )
      .bind(row.id)
      .first<{ attempts: number; last_error: string | null }>();
    const delivered = after === null; // row cleared = sent, or moot (message/member gone)
    return jsonOk({
      delivered,
      error: delivered ? null : (after.last_error ?? 'send failed'),
      parked: delivered ? false : after.attempts >= MAX_ATTEMPTS,
    });
  }

  // POST /admin/api/outbox/:id/dismiss?site_id= — the owner's explicit
  // decision to drop a notification that can never deliver (bot blocked,
  // visitor gone). The chat message stays in history; only the retry stops.
  if (head === 'outbox' && parts[1] && parts[2] === 'dismiss' && method === 'POST') {
    const site = await requireOwnedSiteOwner(request, env, url.searchParams.get('site_id') ?? '');
    const r = await env.DB.prepare(
      `DELETE FROM pending_notifications WHERE id = ? AND site_id = ?`,
    )
      .bind(parts[1], site.id)
      .run();
    if ((r.meta?.changes ?? 0) === 0) throw new ApiError(404, 'not_found', 'no such notification');
    return jsonOk({ dismissed: true });
  }

  return jsonOk({ fallback: true, path });
}

function host(env: Env, request: Request): string {
  return env.WORKER_HOST ?? new URL(request.url).origin;
}

function snippetFor(siteKey: string, base: string): string {
  return `<script>window.STANDBY={siteKey:"${siteKey}",baseUrl:"${base}"};</script>\n<script src="${base}/widget.js" defer></script>`;
}
