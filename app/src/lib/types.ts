// Standby — shared types for the whole Worker.
// Contract: API envelope { ok:true, ...fields } | { ok:false, error:{code,message} }.

export interface Env {
  DB: D1Database;
  CACHE: KVNamespace;
  MEDIA_BUCKET?: R2Bucket; // Pass 23: private media store (all NEW media; KV stays a read-only legacy fallback)
  SESSION_ROOM: DurableObjectNamespace;
  IP_GUARD: DurableObjectNamespace;
  ASSETS: Fetcher;
  MASTER_SECRET: string; // token encryption + cookie HMAC (wrangler secret)
  IP_PEPPER: string; // per-site salt for IP hashing (wrangler secret)
  AUTH_BOT_TOKEN: string; // deployment shared/auth bot — magic links + shared sites
  SHARED_WEBHOOK_SECRET: string; // X-Telegram-Bot-Api-Secret-Token for /api/telegram-shared-webhook
  PAYMENT_WEBHOOK_SECRET: string; // X-Payment-Secret for /api/payments/webhook (auto premium)
  WORKER_HOST?: string; // e.g. https://standby.im (set in deploy)
  PREMIUM_CHECKOUT_URL?: string; // provider checkout link the /premium/ page's Buy button opens (Pass 11)
  PREMIUM_PRICE_LABEL?: string; // free-form price line shown on /premium/, e.g. "$5 / month"
  BKASH_NUMBER?: string; // Pass 21: manual bKash receiving number shown on /premium/ ("01712345678")
  BKASH_TYPE?: string; // "personal" (default, Send Money) | "agent" (Cash Out)
  OPERATOR_CHAT_ID?: string; // Pass 21: numeric chat id where bKash claim cards arrive (string var in production)
}

export type ApiCode =
  | 'invalid_site_key'
  | 'not_found'
  | 'forbidden'
  | 'rate_limited'
  | 'bad_request'
  | 'unauthorized'
  | 'quota_exceeded'
  | 'feature_unavailable' // Pass 22: premium-only media, generic wording visitor-side
  | 'payload_too_large' // Pass 23: free photo over the 1 MB cap — 413, generic wording
  | 'member_forbidden'
  | 'internal';

export class ApiError extends Error {
  status: number;
  code: ApiCode;
  retryAfterMs?: number;
  constructor(status: number, code: ApiCode, message: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

export function jsonOk(data: Record<string, unknown> = {}): Response {
  return Response.json({ ok: true, ...data });
}

export function jsonErr(status: number, code: ApiCode, message: string, retryAfterMs?: number): Response {
  const body: Record<string, unknown> = { ok: false, error: { code, message } };
  if (retryAfterMs !== undefined) body.retryAfterMs = retryAfterMs;
  return Response.json(body, { status });
}

export function errToResponse(e: unknown): Response {
  if (e instanceof ApiError) return jsonErr(e.status, e.code, e.message, e.retryAfterMs);
  console.log(JSON.stringify({ route: 'error', ms: 0, status: 500, detail: String(e) }));
  return jsonErr(500, 'internal', 'Internal error');
}

// ---- D1 row shapes (snake_case in DB, camelCase at the API edge) ----

export interface SiteRow {
  id: string;
  owner_chat_id: number | null;
  owner_telegram_user_id: number | null;
  site_key: string;
  domain: string | null;
  telegram_bot_token: string | null; // AES-GCM envelope
  webhook_secret: string | null;
  start_token: string | null;
  start_token_expires_at: string | null;
  is_active: number;
  is_shared: number; // 1 = served by the deployment bot (no per-site token)
  created_at: string;
}

export interface SiteConfigRow {
  site_id: string;
  greeting: string;
  accent_color: string;
  position: 'bottom-left' | 'bottom-right';
  offline_hours: string | null;
  is_active: number;
  hide_branding: number; // Pass 23: 1 = no "Supported by Standby.im" footer (premium-only, enforced at the config write)
}

export interface SessionRow {
  id: string;
  site_id: string;
  visitor_id: string;
  page_url: string | null;
  last_message_at: string | null;
  nudged_at: string | null; // Pass 23: "still waiting" owner nudge — once per session
  created_at: string;
}

export interface VisitorRow {
  id: string;
  site_id: string;
  display_name: string | null;
  first_seen: string;
  last_active: string;
  email: string | null;
  phone: string | null;
  country: string | null; // Pass 23: visitor context (request.cf.country, ISO-3166 alpha-2)
  device: string | null; // Pass 23: coarse platform ('Android' | 'iOS' | 'Windows' | 'Mac' | 'Linux' | 'Other')
}

/** A registered hosted-service account (one business = one site). */
export interface AccountRow {
  id: string;
  user_id: string; // 'sb-xxxxxxxxx' — owner-facing credential half
  business_name: string;
  logo: string | null; // data URL
  email: string | null;
  phone: string | null;
  password_hash: string; // pbkdf2$…
  plan: 'free' | 'premium';
  plan_changed_at: string | null; // Pass 23: set by every plan flip (downgrade grace + notices)
  previous_plan: string | null; // Pass 23: where the last flip came from ('premium' → grace applies)
  report_enabled: number; // Pass 23: monthly Telegram report toggle (premium, default ON)
  report_now_at: string | null; // Pass 23: "send report now" — once per 24 h
  telegram_user_id: number | null; // set at bot auth
  telegram_chat_id: number | null;
  site_id: string;
  created_at: string;
}

/** A team member (premium): an additional operator bound to one site via an
 *  owner-issued invite. The OWNER is not a team_members row — ownership
 *  lives on accounts/sites. */
export interface TeamMemberRow {
  id: string;
  site_id: string;
  telegram_user_id: number;
  telegram_chat_id: number;
  display_name: string | null;
  joined_at: string;
}

/** One live invite per site (PK) — creating a new one replaces the old. */
export interface TeamInviteRow {
  site_id: string;
  code: string; // 'tm-xxxxxxxxx' — unguessable, possession = authorization
  created_at: string;
  expires_at: string;
  used_at: string | null;
}

/** Premium team size cap: owner + 9 members = 10 operators per business. */
export const MAX_TEAM_MEMBERS = 9;

export interface ChatMessageRow {
  id: string;
  site_id: string;
  session_id: string;
  role: 'visitor' | 'owner' | 'system';
  text: string;
  client_message_id: string | null;
  telegram_message_id: number | null;
  delivery_status: 'sent' | 'delivered' | 'read';
  via_member: string | null; // team member's display name (owner replies only)
  media_id: string | null; // media id (R2 object since Pass 23, legacy KV before)
  media_w: number | null;
  media_h: number | null;
  media_kind: 'photo' | 'voice' | 'file' | 'video' | null; // Pass 19/22; NULL = photo (Pass 17 rows)
  media_name: string | null; // display name for the file kind
  quota_skipped: number; // Pass 22: stored over the daily limit, not notified
  created_at: string;
}

// ---- helpers ----

/** 26-char URL-safe key: two concatenated crypto.randomUUIDs, dashes stripped. */
export function newSiteKey(): string {
  return (crypto.randomUUID() + crypto.randomUUID()).replace(/-/g, '').slice(0, 26);
}

/** Account user id: `sb-` + 9 chars from a lookalike-free alphabet. */
export function newAccountUserId(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const b = crypto.getRandomValues(new Uint8Array(9));
  return `sb-${Array.from(b, (x) => alphabet[x % alphabet.length]!).join('')}`;
}

/** Account user ids look like `sb-xxxxxxxxx` (lowercase, no lookalikes). */
export const ACCOUNT_USER_ID_RE = /^sb-[a-hj-km-np-z2-9]{9}$/;

/** Team invite codes look like `tm-xxxxxxxxx` (same alphabet as user ids). */
export const TEAM_INVITE_CODE_RE = /^tm-[a-hj-km-np-z2-9]{9}$/;

/** Team invite code: `tm-` + 9 chars from the lookalike-free alphabet. */
export function newTeamInviteCode(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const b = crypto.getRandomValues(new Uint8Array(9));
  return `tm-${Array.from(b, (x) => alphabet[x % alphabet.length]!).join('')}`;
}

/** Premium upgrade codes look like `pm-xxxxxxxxx` (same alphabet as user ids). */
export const PREMIUM_CODE_RE = /^pm-[a-hj-km-np-z2-9]{9}$/;

/** Premium code: `pm-` + 9 chars from the lookalike-free alphabet. */
export function newPremiumCode(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const b = crypto.getRandomValues(new Uint8Array(9));
  return `pm-${Array.from(b, (x) => alphabet[x % alphabet.length]!).join('')}`;
}

/** D1 TEXT id: lower(hex(randomblob(16))) equivalent, done at the edge. */
export function newId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function telegramTextEpochToIso(s: number): string {
  return new Date(s * 1000).toISOString();
}
