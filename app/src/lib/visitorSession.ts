// Standby — visitor session identity (Pass 24): the ONE module that decides
// "which visitor session is this request talking about".
//
// Two carriers, verified with the same HMAC construction (MASTER_SECRET,
// site-bound) and the same 30-day lifetime:
//   1. Cookie `standby_session` = `<sid>.<sig32>` — HttpOnly; Secure;
//      SameSite=None; Partitioned; Path=/api/ (CHIPS). Chrome and Edge keep
//      it per top-level site inside the customer-site iframe; Safari (ITP)
//      and Firefox (Total Cookie Protection) still drop or partition it.
//   2. Signed token `<sid>.<exp>.<sig32>` — returned in JSON by bootstrap
//      (restored OR freshly provisioned) and POST /api/chat; carried on every
//      visitor endpoint via the `X-Standby-Session` header and on the
//      WebSocket via `st=` (browsers cannot set headers on WS upgrades).
//      The token is the cross-browser guarantee: it needs no storage on our
//      side and no cookie jar on the visitor's.
//
// Rules (Pass 24 §1):
//   * bound to one site — a token/cookie for site A verifies as null on
//     site B (the HMAC message carries the site id);
//   * tamper-evident — any byte change fails the signature check;
//   * expiring — an expired token is simply "no session", never a 500;
//   * one resolver, `readVisitorSession`: cookie first, then header, then
//     (WS only) the `st=` query parameter. Every visitor endpoint goes
//     through it — no direct cookie parsing anywhere else.
//
// Zero storage cost: signing and verifying are pure HMAC computes — the
// token adds NO D1 write and NO KV write anywhere on the hot path.

import { timingSafeEqual } from './crypto';
import type { Env } from './types';

const SESSION_COOKIE = 'standby_session';
export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000; // 30 days, same as the old cookie Max-Age
const SID_RE = /^[A-Za-z0-9_-]{8,64}$/;

interface CookieSigner {
  hmacHex: (secret: string, msg: string) => Promise<string>;
}

function cookieSigner(env: Env): CookieSigner {
  // Lazy import keeps crypto.ts tree-shakeable in tests; env carries the secret.
  return {
    hmacHex: (secret: string, msg: string) =>
      import('../lib/crypto').then((c) => c.hmacHex(secret, msg)),
  };
}

/** The visitor Set-Cookie header value. CHIPS: `Partitioned` + `SameSite=None`
 *  lets Chrome/Edge keep one jar per top-level site inside the customer-site
 *  iframe; `Path=/api/` keeps it away from admin routes and static assets.
 *  Safari/Firefox may still refuse it — the signed token (Pass 24) is the
 *  guarantee that the chat survives anyway. */
export async function sessionCookie(sessionId: string, siteId: string, env: Env): Promise<string> {
  const sig = (await cookieSigner(env).hmacHex(env.MASTER_SECRET, `sess:${sessionId}:${siteId}`)).slice(0, 32);
  return `${SESSION_COOKIE}=${sessionId}.${sig}; Path=/api/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}; HttpOnly; Secure; SameSite=None; Partitioned`;
}

/** Signed visitor session token: `<sid>.<exp-epoch-seconds>.<sig32>`. */
export async function sessionToken(sessionId: string, siteId: string, env: Env): Promise<string> {
  const exp = Math.floor((Date.now() + SESSION_TTL_MS) / 1000);
  const sig = (await cookieSigner(env).hmacHex(env.MASTER_SECRET, `stok:${sessionId}:${siteId}:${exp}`)).slice(0, 32);
  return `${sessionId}.${exp}.${sig}`;
}

/** Verify a signed token for ONE site. Tampered / expired / foreign-site /
 *  malformed → null ("no session") — never a throw, never a 500. */
async function verifySessionToken(token: string, siteId: string, env: Env): Promise<string | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [sid, expStr, sig] = parts as [string | undefined, string | undefined, string | undefined];
  if (!sid || !expStr || !sig) return null;
  if (!SID_RE.test(sid) || !/^\d{1,14}$/.test(expStr)) return null;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= 0) return null;
  if (exp * 1000 <= Date.now()) return null; // expired → treated as no session
  const expect = (await cookieSigner(env).hmacHex(env.MASTER_SECRET, `stok:${sid}:${siteId}:${exp}`)).slice(0, 32);
  return (await timingSafeEqual(expect, sig)) ? sid : null;
}

/** Read the signed cookie (`<sid>.<sig32>`), verified site-bound. Tampered →
 *  null; a wrong-site cookie fails its signature → null. */
async function readSessionCookie(request: Request, siteId: string, env: Env): Promise<string | null> {
  const raw = request.headers.get('cookie') ?? '';
  const m = /(?:^|;\s*)standby_session=([^;]+)/.exec(raw);
  if (!m) return null;
  const [sid, sig] = m[1]!.split('.');
  if (!sid || !sig || !SID_RE.test(sid)) return null;
  const expect = (await cookieSigner(env).hmacHex(env.MASTER_SECRET, `sess:${sid}:${siteId}`)).slice(0, 32);
  return (await timingSafeEqual(expect, sig)) ? sid : null;
}

/** THE resolver: cookie first (unchanged behavior where it works), then the
 *  `X-Standby-Session` header, then — WebSocket upgrades only, which cannot
 *  carry headers — the `st=` query parameter. `queryToken` is passed solely
 *  by the WS handler; every HTTP endpoint leaves it undefined. */
export async function readVisitorSession(
  request: Request,
  siteId: string,
  env: Env,
  queryToken?: string | null,
): Promise<string | null> {
  const fromCookie = await readSessionCookie(request, siteId, env);
  if (fromCookie) return fromCookie;
  const header = request.headers.get('x-standby-session');
  if (header) {
    const fromHeader = await verifySessionToken(header, siteId, env);
    if (fromHeader) return fromHeader;
  }
  if (queryToken) return verifySessionToken(queryToken, siteId, env);
  return null;
}
