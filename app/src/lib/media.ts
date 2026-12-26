// Standby — media (photo) helpers shared by the upload path, the serve path
// and the Telegram photo flows. Storage contract (Pass 17):
//   - bytes live in KV under `media:<32-hex-id>` with { t, w, h } metadata
//   - 90-day expirationTtl keeps the 1 GB free KV bounded
//   - ids are unguessable (newId) → capability-URL access model, same trust
//     rule as site keys and user ids: possession = access
//   - /api/media/:id serves immutable+public so repeat views are answered by
//     Cloudflare's edge cache and cost zero KV reads

export const MEDIA_MAX_BYTES = 2 * 1024 * 1024; // client resizes to ≤1280px JPEG; screenshots can still hit ~300 KB
export const MEDIA_TTL_SEC = 90 * 24 * 3600;
export const MEDIA_ID_RE = /^[0-9a-f]{32}$/;
export const MEDIA_MIMES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type MediaMime = (typeof MEDIA_MIMES)[number];

export interface MediaMeta {
  t: MediaMime;
  w: number;
  h: number;
}

/** MediaRef — what travels with a message (D1 column → API → widget). */
export interface MediaRef {
  id: string;
  w: number;
  h: number;
}

export function mediaKey(id: string): string {
  return `media:${id}`;
}

/** Magic-byte sniff — never trust a client-sent content-type. */
export function sniffImage(b: Uint8Array): MediaMime | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return null;
}

/** Server-side sanity for client-declared dimensions (layout hints only). */
export function clampDim(v: number): number {
  return Number.isFinite(v) ? Math.min(10000, Math.max(0, Math.round(v))) : 0;
}

/** Store bytes; returns the media id. Throws on KV failure (caller decides
 *  whether that's fatal — visitor upload: 500; telegram receive: degrade). */
export async function putMedia(env: { CACHE: KVNamespace }, bytes: Uint8Array, mime: MediaMime, w: number, h: number): Promise<string> {
  const { newId } = await import('./types');
  const id = newId();
  await env.CACHE.put(mediaKey(id), bytes, {
    metadata: { t: mime, w: clampDim(w), h: clampDim(h) } satisfies MediaMeta,
    expirationTtl: MEDIA_TTL_SEC,
  });
  return id;
}
