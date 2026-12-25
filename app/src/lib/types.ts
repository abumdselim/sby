// Standby — shared types for the whole Worker.
// Contract: API envelope { ok:true, ...fields } | { ok:false, error:{code,message} }.

export interface Env {
  DB: D1Database;
  CACHE: KVNamespace;
  SESSION_ROOM: DurableObjectNamespace;
  IP_GUARD: DurableObjectNamespace;
  ASSETS: Fetcher;
  MASTER_SECRET: string; // token encryption + cookie HMAC (wrangler secret)
  IP_PEPPER: string; // per-site salt for IP hashing (wrangler secret)
  AUTH_BOT_TOKEN: string; // deployment shared/auth bot — magic links + shared sites
  SHARED_WEBHOOK_SECRET: string; // X-Telegram-Bot-Api-Secret-Token for /api/telegram-shared-webhook
  WORKER_HOST?: string; // e.g. https://try.standby.im (set in deploy)
}

export type ApiCode =
  | 'invalid_site_key'
  | 'not_found'
  | 'forbidden'
  | 'rate_limited'
  | 'bad_request'
  | 'unauthorized'
  | 'quota_exceeded'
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
}

export interface SessionRow {
  id: string;
  site_id: string;
  visitor_id: string;
  page_url: string | null;
  last_message_at: string | null;
  created_at: string;
}

export interface VisitorRow {
  id: string;
  site_id: string;
  display_name: string | null;
  first_seen: string;
  last_active: string;
}

export interface ChatMessageRow {
  id: string;
  site_id: string;
  session_id: string;
  role: 'visitor' | 'owner' | 'system';
  text: string;
  client_message_id: string | null;
  telegram_message_id: number | null;
  delivery_status: 'sent' | 'delivered' | 'read';
  created_at: string;
}

// ---- helpers ----

/** 26-char URL-safe key: two concatenated crypto.randomUUIDs, dashes stripped. */
export function newSiteKey(): string {
  return (crypto.randomUUID() + crypto.randomUUID()).replace(/-/g, '').slice(0, 26);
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
