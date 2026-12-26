// Standby — rate-limit client side. All counters live in Durable Objects
// (SQLite-backed, hibernation-legal on the free tier). KV is explicitly NOT
// used for counters: the free plan allows only 1,000 KV writes/day total.
//
// Free-tier math: DO free tier = 100k requests/day + 13,000 GB-s/day
// duration; hibernation-eligible idle is NOT billed duration; incoming
// WebSocket messages bill at 20:1 (100 frames ≈ 5 billed requests);
// auto-responses add no wall-clock time.

export interface RateResult {
  allowed: boolean;
  retryAfterMs?: number;
}

/** Per-session limits (SessionRoom DO): 10/min, 100/hour, 1000/day. */
export const SESSION_LIMITS: Array<{ name: string; limit: number; windowMs: number }> = [
  { name: 'per_minute', limit: 10, windowMs: 60_000 },
  { name: 'per_hour', limit: 100, windowMs: 3_600_000 },
  { name: 'per_day', limit: 1000, windowMs: 86_400_000 },
];

/** Per-IP limits (IpGuard DO): 30/min across sessions of that site. */
export const IP_LIMITS: Array<{ name: string; limit: number; windowMs: number }> = [
  { name: 'ip_per_minute', limit: 30, windowMs: 60_000 },
];

/** New-session cooldown: max 3 messages in the session's first 30 s. */
export const NEW_SESSION_COOLDOWN = { limit: 3, windowMs: 30_000 };

/** Media uploads (Pass 17): separate DO windows from text messages —
 *  10/min + 30/day per session, 30/min per IP. KV writes are the shared
 *  free-tier budget (1,000/day), so uploads stay deliberately tighter than
 *  text. */
export const MEDIA_SESSION_LIMITS: Array<{ name: string; limit: number; windowMs: number }> = [
  { name: 'media_per_minute', limit: 10, windowMs: 60_000 },
  { name: 'media_per_day', limit: 30, windowMs: 86_400_000 },
];

export const MEDIA_IP_LIMITS: Array<{ name: string; limit: number; windowMs: number }> = [
  { name: 'media_ip_per_minute', limit: 30, windowMs: 60_000 },
];

/** Call a DO's rateLimit over each (limit, window) pair; first breach wins.
 *  The stub's RPC surface exposes rateLimit directly (DurableObject RPC). */
export async function checkLimits(
  stub: RateLimiter,
  key: string,
  pairs: Array<{ limit: number; windowMs: number }>,
): Promise<RateResult> {
  for (const p of pairs) {
    const r = await stub.rateLimit(key, p.limit, p.windowMs);
    if (!r.allowed) {
      return r;
    }
  }
  return { allowed: true };
}

/** Media reference as it travels through DO events and the widget. */
export interface MediaRef {
  id: string;
  w: number;
  h: number;
}

/** Minimal structural interface for a DO stub that answers rateLimit. */
export interface RateLimiter {
  rateLimit(key: string, limit: number, windowMs: number): Promise<RateResult>;
}

/** SessionRoom's RPC surface as used by handlers. */
export interface RoomApi extends RateLimiter {
  cooldownCheck(limit: number, windowMs: number): Promise<RateResult>;
  pushOwnerMessage(text: string, messageId: string, telegramMessageId: number | null, media?: MediaRef | null): Promise<void>;
  pushTyping(): Promise<void>; // ephemeral presence broadcast (Pass 20)
  eventsAfter(seq: number): Promise<Array<{ type: string; text: string; seq: number; media?: MediaRef | null }>>;
}

/** Alias for handlers that only push. */
export type OwnerPusher = RoomApi;
