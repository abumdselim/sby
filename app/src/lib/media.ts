// Standby — media helpers shared by the upload path, the serve path
// and the Telegram media flows. Storage contract (Pass 17, extended in
// Pass 19 to voice notes and PDF files, in Pass 22 to video):
//   - bytes live in KV under `media:<32-hex-id>` with { t, w, h, k, n, d }
//     metadata (k = kind, n = display name for files, d = audio duration)
//   - 90-day expirationTtl keeps the 1 GB free KV bounded
//   - ids are unguessable (newId) → capability-URL access model, same trust
//     rule as site keys and user ids: possession = access
//   - /api/media/:id serves immutable+public so repeat views are answered by
//     Cloudflare's edge cache and cost zero KV reads

export const MEDIA_MAX_BYTES = 2 * 1024 * 1024; // client resizes to ≤1280px JPEG; screenshots can still hit ~300 KB
export const VIDEO_MAX_BYTES = 8 * 1024 * 1024; // Pass 22: video rides the same KV (value cap 25 MiB) but stays bounded; Telegram's bot download limit (20 MB) comfortably covers it both directions
export const MEDIA_TTL_SEC = 90 * 24 * 3600;
export const MEDIA_ID_RE = /^[0-9a-f]{32}$/;
export const MEDIA_MIMES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type MediaMime = (typeof MEDIA_MIMES)[number];

/** The four kinds a chat message can carry. Old KV/D1 rows without a kind
 *  are photos (Pass 17 world) — kindFromMeta keeps that promise. */
export type MediaKind = 'photo' | 'voice' | 'file' | 'video';

/** Size cap per kind — the one place the number lives (Pass 22: video 8 MB,
 *  everything else 2 MB). */
export function maxBytesForKind(kind: MediaKind): number {
  return kind === 'video' ? VIDEO_MAX_BYTES : MEDIA_MAX_BYTES;
}

export interface MediaMeta {
  t: string; // sniffed content-type
  w: number;
  h: number;
  k?: MediaKind; // absent on Pass 17 rows → photo
  n?: string; // display name (file kind only)
  d?: number; // audio duration seconds (voice kind only)
}

/** MediaRef — what travels with a message (D1 column → API → widget). */
export interface MediaRef {
  id: string;
  w: number;
  h: number;
  kind?: MediaKind | null;
  name?: string | null;
  dur?: number | null;
}

/** Back-compat: a stored row with no kind metadata is a photo. */
export function kindFromMeta(meta: MediaMeta | null | undefined): MediaKind {
  return meta?.k ?? 'photo';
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

/** Audio magic bytes the widget recorder and Telegram actually produce:
 *  OggS (Firefox voice, every Telegram voice note), EBML/webm (Chrome,
 *  Edge, Android recorders), MP3 (ID3 or raw frame sync), RIFF/WAVE and
 *  ftyp (Safari records audio/mp4). One shared allowlist for both the
 *  upload path and the owner-reply download path. */
export function sniffAudio(b: Uint8Array): string | null {
  if (b.length < 12) return null;
  if (b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53) return 'audio/ogg'; // OggS
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'audio/webm'; // EBML
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return 'audio/mpeg'; // ID3
  if (b[0] === 0xff && (b[1] === 0xfb || b[1] === 0xf3 || b[1] === 0xf2 || b[1] === 0xe3)) return 'audio/mpeg';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x41 && b[10] === 0x56 && b[11] === 0x45) return 'audio/wav'; // RIFF…WAVE
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return 'audio/mp4'; // ftyp box (Safari MediaRecorder)
  return null;
}

/** PDF magic: `%PDF-` — the one document kind allowed. */
export function sniffPdf(b: Uint8Array): boolean {
  return b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d;
}

/** ftyp major_brand values that mean VIDEO (Pass 22). Distinguished from the
 *  audio brands sniffAudio's ftyp arm accepts for Safari voice notes ('M4A ',
 *  'mp42' audio profiles…): the allowlist below is video-only, so an
 *  audio-only .m4a claimed as video is rejected (cross-kind, by bytes). */
const MP4_VIDEO_BRANDS = new Set([
  'isom', 'iso2', 'mp41', 'mp42', 'avc1', 'dash', 'qt  ', // MOV
  '3gp5', '3gp4', '3gg', // 3GPP mobile video
]);

/** Matroska/WebM codec-id strings that only a VIDEO track carries. An
 *  audio-only .webm (voice notes) has A_OPUS and no V_* track — scanning the
 *  first 256 KB for a V_ codec id separates the two honestly at the byte
 *  level, same allowlist discipline as every other kind. */
const WEBM_VIDEO_CODECS = ['V_VP8', 'V_VP9', 'V_AV1', 'V_MPEG4', 'V_THEORA', 'V_MJPEG'];

/** Video magic bytes: MP4/MOV (ftyp box, video brand) or WebM (EBML with a
 *  real video track). Cross-kind bytes are rejected. */
export function sniffVideo(b: Uint8Array): string | null {
  if (b.length < 12) return null;
  // ftyp box: bytes 4..8 = 'ftyp', 8..12 = major brand
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const brand = String.fromCharCode(b[8]!, b[9]!, b[10]!, b[11]!);
    if (MP4_VIDEO_BRANDS.has(brand)) return brand === 'qt  ' ? 'video/quicktime' : 'video/mp4';
    return null; // audio ftyp brand (M4A …) is NOT a video — cross-kind
  }
  // EBML/WebM: needs a video track (V_* codec id) in the head of the file
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    const window = b.subarray(0, Math.min(b.length, 256 * 1024));
    const text = latin1(window);
    if (WEBM_VIDEO_CODECS.some((c) => text.includes(c))) return 'video/webm';
    return null; // audio-only webm (a voice note) — not a video
  }
  return null;
}

function latin1(b: Uint8Array): string {
  let out = '';
  const chunk = 8192;
  for (let i = 0; i < b.length; i += chunk) {
    out += String.fromCharCode(...b.subarray(i, Math.min(i + chunk, b.length)));
  }
  return out;
}

/** The sniff for a declared kind: photo → image, voice → audio, file → PDF,
 *  video → MP4/MOV/WebM. Cross-kind bytes are rejected (a PNG claimed as
 *  voice never lands in KV; an audio .m4a claimed as video never does). */
export function sniffForKind(b: Uint8Array, kind: MediaKind): string | null {
  if (kind === 'photo') return sniffImage(b);
  if (kind === 'voice') return sniffAudio(b);
  if (kind === 'video') return sniffVideo(b);
  return sniffPdf(b) ? 'application/pdf' : null;
}

/** Server-side sanity for client-declared dimensions (layout hints only). */
export function clampDim(v: number): number {
  return Number.isFinite(v) ? Math.min(10000, Math.max(0, Math.round(v))) : 0;
}

/** File display name: trimmed, ≤80 chars, no control chars — rendered in the
 *  widget file card and the Telegram caption. Cosmetic only (never used for
 *  storage paths or content decisions, which stay magic-byte-driven). */
export function sanitizeMediaName(name: string | null | undefined): string | null {
  if (!name) return null;
  const clean = name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80);
  return clean || null;
}

/** Audio duration seconds (player hint). */
export function clampDur(v: number): number {
  return Number.isFinite(v) ? Math.min(600, Math.max(0, Math.round(v))) : 0;
}

/** Store bytes; returns the media id. Throws on KV failure (caller decides
 *  whether that's fatal — visitor upload: 500; telegram receive: degrade). */
export async function putMedia(
  env: { CACHE: KVNamespace },
  bytes: Uint8Array,
  mime: string,
  w: number,
  h: number,
  opts?: { kind?: MediaKind; name?: string | null; dur?: number },
): Promise<string> {
  const { newId } = await import('./types');
  const id = newId();
  const kind = opts?.kind ?? 'photo';
  const meta: MediaMeta = {
    t: mime,
    w: clampDim(w),
    h: clampDim(h),
    k: kind,
    ...(kind === 'file' && sanitizeMediaName(opts?.name) ? { n: sanitizeMediaName(opts?.name)! } : {}),
    ...(kind === 'voice' && opts?.dur ? { d: clampDur(opts.dur) } : {}),
  };
  await env.CACHE.put(mediaKey(id), bytes, {
    metadata: meta,
    expirationTtl: MEDIA_TTL_SEC,
  });
  return id;
}
