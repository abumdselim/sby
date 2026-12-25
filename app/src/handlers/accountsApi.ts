// Standby — hosted-service account API (public, no admin session).
//   POST /api/register        {business_name, logo?, email?, phone?, password}
//                             → {user_id, site_key, snippet, bot}
//   GET  /api/logo/:userId    → the business logo image (public; the widget
//                               header and Telegram sendPhoto both use it)
//   POST /api/mini/login      {user_id, password} → admin session cookie
//                             (Mini App dashboard gate)
//
// One registered account = one business = one site (is_shared=1). The
// Telegram binding is NOT done here — the owner sends the user ID inside the
// shared bot, and only that path writes accounts.telegram_chat_id and
// sites.owner_chat_id (see telegramWebhook.ts handleAccountAuth).

import type { Env, AccountRow } from '../lib/types';
import { ApiError, jsonOk, newId, newSiteKey, newAccountUserId, ACCOUNT_USER_ID_RE, nowIso } from '../lib/types';
import { hashPassword, verifyPassword, ipHash } from '../lib/crypto';
import { checkLimits } from '../lib/ratelimit';
import type { RateLimiter } from '../lib/ratelimit';
import { issueAdminCookie } from './adminApi';

const LOGO_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const LOGO_MAX_CHARS = 96_000; // ~70 KB binary — client resizes to ≤192 px
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,64}\.[^\s@]{2,}$/;
const PHONE_RE = /^[+0-9 ()-]{5,24}$/;

interface RegisterBody {
  business_name?: string;
  logo?: string | null;
  email?: string | null;
  phone?: string | null;
  password?: string;
}

export async function handleAccountsApi(request: Request, env: Env, path: string): Promise<Response> {
  const method = request.method;

  // ---- POST /api/register ----
  if (path === '/api/register' && method === 'POST') {
    // Abuse control: 3 registrations/hour per IP (IpGuard DO, never KV).
    const ip = request.headers.get('cf-connecting-ip') ?? '0.0.0.0';
    const ipKey = await ipHash(env.IP_PEPPER, ip);
    const guard = env.IP_GUARD.get(env.IP_GUARD.idFromName(`register:${ipKey}`)) as unknown as RateLimiter;
    const rl = await checkLimits(guard, 'register', [{ limit: 3, windowMs: 3_600_000 }]);
    if (!rl.allowed) throw new ApiError(429, 'rate_limited', 'Too many signups from this network; try again later', rl.retryAfterMs);

    const body = (await request.json().catch(() => null)) as RegisterBody | null;
    const business = (body?.business_name ?? '').trim();
    if (business.length < 2 || business.length > 80) throw new ApiError(400, 'bad_request', 'business name must be 2-80 characters');

    const password = body?.password ?? '';
    if (password.length < 8 || password.length > 200) throw new ApiError(400, 'bad_request', 'password must be at least 8 characters');

    const logo = body?.logo ?? null;
    if (logo !== null) {
      if (!LOGO_RE.test(logo) || logo.length > LOGO_MAX_CHARS) {
        throw new ApiError(400, 'bad_request', 'logo must be a small PNG/JPEG/WebP image (the form resizes it)');
      }
    }

    const email = body?.email ? body.email.trim().slice(0, 120) : null;
    if (email && !EMAIL_RE.test(email)) throw new ApiError(400, 'bad_request', 'email does not look valid');
    const phone = body?.phone ? body.phone.trim().slice(0, 24) : null;
    if (phone && !PHONE_RE.test(phone)) throw new ApiError(400, 'bad_request', 'phone does not look valid');

    // Create the site + config + account. The user_id is unguessable, so
    // possession of it = authorization to claim (same rule as site keys).
    let userId = newAccountUserId();
    for (let i = 0; i < 5; i++) {
      const clash = await env.DB.prepare(`SELECT 1 FROM accounts WHERE user_id = ?`).bind(userId).first();
      if (!clash) break;
      userId = newAccountUserId();
    }

    const siteId = newId();
    const siteKey = newSiteKey();
    const passwordHash = await hashPassword(password);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO sites (id, site_key, domain, is_shared, is_active, created_at)
         VALUES (?, ?, ?, 1, 1, ?)`,
      ).bind(siteId, siteKey, business, nowIso()),
      env.DB.prepare(`INSERT INTO site_configs (site_id) VALUES (?)`).bind(siteId),
      env.DB.prepare(
        `INSERT INTO accounts (id, user_id, business_name, logo, email, phone, password_hash, plan, site_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'free', ?, ?)`,
      ).bind(newId(), userId, business, logo, email, phone, passwordHash, siteId, nowIso()),
    ]);

    const host = env.WORKER_HOST ?? new URL(request.url).origin;
    return jsonOk({
      user_id: userId,
      site_id: siteId,
      site_key: siteKey,
      snippet: snippetFor(siteKey, host),
      next_step: `Send ${userId} to @standbyimbot in Telegram to connect your business.`,
    });
  }

  // ---- GET /api/logo/:userId ----
  const logoMatch = /^\/api\/logo\/([a-z0-9-]{3,32})$/.exec(path);
  if (logoMatch && method === 'GET') {
    const account = await env.DB.prepare(`SELECT logo FROM accounts WHERE user_id = ?`)
      .bind(logoMatch[1]!.toLowerCase())
      .first<{ logo: string | null }>();
    if (!account?.logo || !LOGO_RE.test(account.logo)) throw new ApiError(404, 'not_found', 'no logo');
    const m = /^data:(image\/[a-z+]+);base64,(.+)$/.exec(account.logo)!;
    const bytes = Uint8Array.from(atob(m[2]!), (c) => c.charCodeAt(0));
    return new Response(bytes, {
      headers: {
        'content-type': m[1]!,
        'cache-control': 'public, max-age=3600',
      },
    });
  }

  // ---- POST /api/mini/login ----
  if (path === '/api/mini/login' && method === 'POST') {
    // Password brute-force guard: 5 attempts / 10 min per IP.
    const ip = request.headers.get('cf-connecting-ip') ?? '0.0.0.0';
    const ipKey = await ipHash(env.IP_PEPPER, ip);
    const guard = env.IP_GUARD.get(env.IP_GUARD.idFromName(`mini:${ipKey}`)) as unknown as RateLimiter;
    const rl = await checkLimits(guard, 'login', [{ limit: 5, windowMs: 10 * 60_000 }]);
    if (!rl.allowed) throw new ApiError(429, 'rate_limited', 'Too many attempts; wait 10 minutes', rl.retryAfterMs);

    const body = (await request.json().catch(() => null)) as { user_id?: string; password?: string } | null;
    const userId = (body?.user_id ?? '').trim().toLowerCase();
    const password = body?.password ?? '';
    if (!userId || !password) throw new ApiError(400, 'bad_request', 'user ID and password required');

    const account = await env.DB.prepare(`SELECT * FROM accounts WHERE user_id = ?`)
      .bind(userId)
      .first<AccountRow>();
    // One generic error for unknown id AND wrong password — no oracle.
    if (!account || !(await verifyPassword(password, account.password_hash))) {
      throw new ApiError(401, 'unauthorized', 'wrong user ID or password');
    }
    if (account.telegram_user_id === null || account.telegram_chat_id === null) {
      // The Mini App is only reachable from the bot, so in practice the
      // account is always bound by the time this fires — but keep the rule
      // explicit: the dashboard opens only after bot authentication.
      throw new ApiError(403, 'forbidden', 'Send your user ID to the bot in Telegram first, then come back');
    }

    // Same signed session the magic-link flow issues → every /admin/api/*
    // endpoint (owner-scoped) works for the Mini App unchanged.
    const res = jsonOk({
      site_id: account.site_id,
      business_name: account.business_name,
      user_id: account.user_id,
      plan: account.plan,
    });
    res.headers.append('set-cookie', await issueAdminCookie(env, account.telegram_user_id));
    return res;
  }

  throw new ApiError(404, 'not_found', 'no such route');
}

function snippetFor(siteKey: string, base: string): string {
  return `<script>window.STANDBY={siteKey:"${siteKey}",baseUrl:"${base}"};</script>\n<script src="${base}/widget.js" defer></script>`;
}
