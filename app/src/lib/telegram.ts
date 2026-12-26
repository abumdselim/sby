// Standby — Telegram Bot API client. All outbound Telegram calls go through
// callBotApi; no direct fetch to api.telegram.org anywhere else in the repo.
// Tokens appear only as parameters and are redacted (first6+last4) in any
// preview. The webhook secret never appears in any log line.

import { timingSafeEqual } from './crypto';

export interface TgResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
}

export interface TgPhotoSize {
  file_id: string;
  width: number;
  height: number;
  file_size?: number;
}

export interface TgDocument {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TgVoice {
  file_id: string;
  duration?: number;
  mime_type?: string; // 'audio/ogg' — Telegram voice notes are Opus-in-Ogg
  file_size?: number;
}

export interface TgAudio {
  file_id: string;
  duration?: number;
  title?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TgMessage {
  message_id: number;
  from?: { id: number; first_name?: string; username?: string };
  chat: { id: number; type: string };
  date: number;
  text?: string;
  caption?: string; // media messages carry their words here
  photo?: TgPhotoSize[]; // progressive sizes, last = largest
  document?: TgDocument;
  voice?: TgVoice;
  audio?: TgAudio;
  video?: { file_id?: string; duration?: number; width?: number; height?: number; file_size?: number };
  sticker?: { file_id?: string }; // unsupported — webhook gates explain
  animation?: { file_id?: string }; // unsupported — webhook gates explain
  video_note?: { file_id?: string; duration?: number };
  reply_to_message?: { message_id: number };
}

export function isImageDocument(msg: TgMessage): boolean {
  return !!msg.document && typeof msg.document.mime_type === 'string' && msg.document.mime_type.startsWith('image/');
}

/** Does the update carry a kind Standby can deliver (words, photo, voice,
 *  audio, document or video)? Gates route on this — anything else needs the
 *  unsupported-media explanation, not silence. Video is deliverable (Pass 22,
 *  premium) — the plan gate lives at the store path, not here. */
export function hasSupportedContent(msg: TgMessage): boolean {
  return !!(msg.text || msg.photo || msg.voice || msg.audio || msg.document || msg.video || msg.video_note);
}

/** Present-but-unsupported media kinds (sticker, animation): the owner gets
 *  an honest explanation card, never silence. */
export function hasUnsupportedMedia(msg: TgMessage): boolean {
  return !!(msg.sticker || msg.animation);
}

/** What an owner's REPLY carries, normalized for the store path:
 *  photo  → largest photo variant, or an image document
 *  voice  → a voice note (Telegram OGG/Opus) or an uploaded audio file —
 *           both render as a playback bubble in the widget
 *  file   → a document (bytes are re-sniffed: only PDF stores and serves)
 *  video  → msg.video or a round video note (Pass 22, premium only — the
 *           caller checks the plan before storing)
 *  null   → unsupported kind — caller explains. */
export type OwnerMedia =
  | { kind: 'photo'; fileId: string; w: number; h: number; name: null }
  | { kind: 'voice'; fileId: string; dur: number; name: null }
  | { kind: 'file'; fileId: string; name: string | null }
  | { kind: 'video'; fileId: string; dur: number; name: null };

export function pickOwnerMedia(msg: TgMessage): OwnerMedia | null {
  const photo = pickTelegramPhoto(msg);
  if (photo) return { kind: 'photo', fileId: photo.file_id, w: photo.width, h: photo.height, name: null };
  if (msg.voice) return { kind: 'voice', fileId: msg.voice.file_id, dur: msg.voice.duration ?? 0, name: null };
  if (msg.audio) return { kind: 'voice', fileId: msg.audio.file_id, dur: msg.audio.duration ?? 0, name: null };
  if (msg.video) return { kind: 'video', fileId: msg.video.file_id!, dur: msg.video.duration ?? 0, name: null };
  if (msg.video_note) return { kind: 'video', fileId: msg.video_note.file_id!, dur: msg.video_note.duration ?? 0, name: null };
  if (msg.document) return { kind: 'file', fileId: msg.document.file_id, name: msg.document.file_name ?? null };
  return null;
}

/** Largest photo variant Telegram attached (photos arrive small→large). */
export function pickTelegramPhoto(msg: TgMessage): TgPhotoSize | null {
  if (msg.photo && msg.photo.length) return msg.photo[msg.photo.length - 1]!;
  return null;
}

/** Free-plan photo reply picker (Pass 23): walk the sizes from LARGEST down
 *  and take the first whose declared file_size fits the Free cap — Telegram
 *  photos arrive progressive, so there is almost always a smaller variant
 *  that fits. Sizes with no declared file_size are skipped (never guessed).
 *  null → no variant fits; the caller degrades to the caption-as-text card. */
export function pickFreePhoto(msg: TgMessage, capBytes: number): TgPhotoSize | null {
  if (!msg.photo || !msg.photo.length) return null;
  for (let i = msg.photo.length - 1; i >= 0; i--) {
    const p = msg.photo[i]!;
    if (typeof p.file_size === 'number' && p.file_size > 0 && p.file_size <= capBytes) return p;
  }
  return null;
}

/** Owner-card visitor context (Pass 23): ` · 🇧🇩 Android` appended when the
 *  visitor row carries it. Empty string → the card is byte-identical to the
 *  Pass 22 shape. */
export function contextSuffix(ctx?: { country?: string | null; device?: string | null } | null): string {
  if (!ctx) return '';
  const flag = countryFlag(ctx.country ?? null);
  const dev = ctx.device ? escapeHtml(ctx.device) : '';
  if (!flag && !dev) return '';
  return ` · ${[flag, dev].filter(Boolean).join(' ')}`;
}

/** Country-code → emoji flag (regional indicators). Empty for non-codes. */
export function countryFlag(cc: string | null | undefined): string {
  if (!cc || !/^[A-Z]{2}$/.test(cc)) return '';
  return String.fromCodePoint(...[...cc].map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65));
}

export interface TgCallbackQuery {
  id: string;
  from: { id: number; first_name?: string; username?: string };
  message?: { message_id: number; chat: { id: number; type: string } };
  data?: string; // button payload — Standby's: 'bkc:<id>' approve / 'bkx:<id>' reject (Pass 21)
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
}

const TG_SEND_CEILING = 3500; // Telegram's own cap is 4096; ours is lower.

/** POST https://api.telegram.org/bot<token>/<method>, JSON in/out.
 *  Retries exactly once on 429 honoring parameters.retry_after.
 *  Never throws on 4xx — returns { ok, result, error }. */
export async function callBotApi<T>(
  method: string,
  token: string,
  payload: Record<string, unknown>,
): Promise<TgResponse<T>> {
  const url = `https://api.telegram.org/bot${token}/${method}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    return { ok: false, description: 'network error' };
  }
  if (res.status === 429) {
    const first = (await res.json().catch((): TgResponse<T> => ({ ok: false, description: '429' }))) as TgResponse<T>;
    const waitMs = (first.parameters?.retry_after ?? 1) * 1000;
    await new Promise((r) => setTimeout(r, waitMs));
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch {
      return { ok: false, description: 'network error on retry' };
    }
  }
  return (await res.json().catch((): TgResponse<T> => ({ ok: false, description: 'bad json' }))) as TgResponse<T>;
}

/** Multipart variant of callBotApi for file uploads (sendPhoto with bytes).
 *  Same contract: one 429 retry honoring retry_after, never throws on 4xx.
 *  The file is referenced as attach://<fileField> per the Bot API upload
 *  convention; fields carry the remaining parameters. */
export async function callBotApiMultipart<T>(
  method: string,
  token: string,
  fields: Record<string, string>,
  fileField: string,
  fileBytes: Uint8Array,
  fileMime: string,
  fileName: string,
): Promise<TgResponse<T>> {
  const url = `https://api.telegram.org/bot${token}/${method}`;
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', body: buildMultipart(fields, fileField, fileBytes, fileMime, fileName) });
  } catch {
    return { ok: false, description: 'network error' };
  }
  if (res.status === 429) {
    const first = (await res.json().catch((): TgResponse<T> => ({ ok: false, description: '429' }))) as TgResponse<T>;
    const waitMs = (first.parameters?.retry_after ?? 1) * 1000;
    await new Promise((r) => setTimeout(r, waitMs));
    try {
      res = await fetch(url, { method: 'POST', body: buildMultipart(fields, fileField, fileBytes, fileMime, fileName) });
    } catch {
      return { ok: false, description: 'network error on retry' };
    }
  }
  return (await res.json().catch((): TgResponse<T> => ({ ok: false, description: 'bad json' }))) as TgResponse<T>;
}

function buildMultipart(fields: Record<string, string>, fileField: string, fileBytes: Uint8Array, fileMime: string, fileName: string): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  fd.append(fileField, new Blob([fileBytes], { type: fileMime }), fileName);
  return fd;
}

/** The media twin of sendOwnerNotification: same 3-line card, delivered as
 *  sendPhoto / sendVoice / sendAudio / sendDocument with the visitor's media
 *  attached and the card as the caption (Bot API caption cap = 1024 chars,
 *  ours 800). The R1 anchor still works: every send method returns the
 *  message_id the owner replies under.
 *  Kind rules (Pass 19):
 *    photo → sendPhoto
 *    voice → sendVoice for OGG bytes (Telegram's voice-note contract), sendAudio
 *            for the other recorders' formats (webm/mp4/mp3/wav — still a
 *            playable audio player, just not a waveform voice note)
 *    file  → sendDocument (PDF) with the display name as the file name */
export interface OwnerMediaPayload {
  bytes: Uint8Array;
  mime: string;
  kind: 'photo' | 'voice' | 'file' | 'video';
  name?: string | null;
  dur?: number | null;
}

export async function sendOwnerMediaNotification(
  token: string,
  ownerChatId: number,
  visitorName: string,
  pageUrl: string | null,
  caption: string,
  sentAt: string,
  media: OwnerMediaPayload,
  ctx?: { country?: string | null; device?: string | null } | null,
): Promise<{ ok: boolean; messageId?: number; error?: string; retryAfter?: number }> {
  const name = escapeHtml(visitorName || 'Visitor');
  const when = escapeHtml(sentAt.slice(11, 16)); // HH:MM UTC
  const page = pageUrl ? ` · ${escapeHtml(truncate(pageUrl, 40))}` : '';
  const context = contextSuffix(ctx);
  const cap = escapeHtml(truncate(caption, 600));
  const card =
    `<b>${name}</b> (${when} UTC${page}${context})\n` +
    (cap ? `${cap}\n` : '') +
    `↩ Reply under this notification — your reply goes straight to the visitor.`;
  const common = {
    chat_id: String(ownerChatId),
    caption: card,
    parse_mode: 'HTML',
    reply_markup: JSON.stringify({ force_reply: true, selective: true }),
  };

  let method: string;
  let fileField: string;
  let fileName: string;
  let extra: Record<string, string> = {};
  if (media.kind === 'photo') {
    method = 'sendPhoto';
    fileField = 'photo';
    fileName = 'photo';
  } else if (media.kind === 'voice') {
    if (media.mime === 'audio/ogg') {
      method = 'sendVoice';
      fileField = 'voice';
      fileName = 'voice.ogg';
      if (media.dur && media.dur > 0) extra = { duration: String(media.dur) };
    } else {
      // Chrome/Safari recorders produce webm/mp4 — sendAudio gives the owner
      // a playable player; only Opus-in-Ogg earns the voice-note waveform.
      method = 'sendAudio';
      fileField = 'audio';
      fileName = `recording.${media.mime === 'audio/mpeg' ? 'mp3' : media.mime === 'audio/wav' ? 'wav' : media.mime === 'audio/mp4' ? 'm4a' : 'webm'}`;
      extra = { title: truncate(visitorName || 'Visitor', 64), performer: 'Website chat' };
      if (media.dur && media.dur > 0) extra = { ...extra, duration: String(media.dur) };
    }
  } else if (media.kind === 'video') {
    method = 'sendVideo';
    fileField = 'video';
    fileName = media.mime === 'video/quicktime' ? 'video.mov' : media.mime === 'video/webm' ? 'video.webm' : 'video.mp4';
    extra = { supports_streaming: 'true' };
    if (media.dur && media.dur > 0) extra = { ...extra, duration: String(media.dur) };
  } else {
    method = 'sendDocument';
    fileField = 'document';
    fileName = media.name?.replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 80) || 'file.pdf';
  }

  const r = await callBotApiMultipart<TgMessage>(method, token, { ...common, ...extra }, fileField, media.bytes, media.mime, fileName);
  if (r.ok && r.result) return { ok: true, messageId: r.result.message_id };
  return { ok: false, error: r.description, retryAfter: r.parameters?.retry_after };
}

/** getFile → the download path for one Telegram file (photos stay small:
 *  the largest photo variant is ≤ ~300 KB; image documents are capped by the
 *  caller). Returns the raw bytes, or ok:false — callers degrade to text. */
export async function downloadTelegramFile(
  token: string,
  fileId: string,
): Promise<{ ok: boolean; bytes?: Uint8Array; mime?: string; error?: string }> {
  const meta = await callBotApi<{ file_path?: string }>('getFile', token, { file_id: fileId });
  if (!meta.ok || !meta.result?.file_path) return { ok: false, error: meta.description ?? 'getFile failed' };
  let res: Response;
  try {
    res = await fetch(`https://api.telegram.org/file/bot${token}/${meta.result.file_path}`);
  } catch {
    return { ok: false, error: 'network error' };
  }
  if (!res.ok) return { ok: false, error: `file download ${res.status}` };
  return { ok: true, bytes: new Uint8Array(await res.arrayBuffer()), mime: res.headers.get('content-type') ?? 'application/octet-stream' };
}

export function sanitizeForTelegram(s: string): string {
  return s.replace(ZERO_WIDTH_RE, '').replace(/\r\n?/g, '\n').trim().slice(0, 4096);
}

const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g;

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** The 3-line owner notification card, tuned for the phone's notification
 *  stack. ForceReply(selective) puts the Reply affordance on the card itself
 *  (R1: UX as a correctness mechanism). Returns the sent message id, or null
 *  on failure — the caller then leaves the row for the outbox. */
export async function sendOwnerNotification(
  token: string,
  ownerChatId: number,
  visitorName: string,
  pageUrl: string | null,
  text: string,
  sentAt: string,
  ctx?: { country?: string | null; device?: string | null } | null,
): Promise<{ ok: boolean; messageId?: number; error?: string; retryAfter?: number }> {
  const name = escapeHtml(visitorName || 'Visitor');
  const when = escapeHtml(sentAt.slice(11, 16)); // HH:MM UTC
  const page = pageUrl ? ` · ${escapeHtml(truncate(pageUrl, 40))}` : '';
  const context = contextSuffix(ctx);
  const body = escapeHtml(truncate(text, 200));
  const card =
    `<b>${name}</b> (${when} UTC${page}${context})\n` +
    `${body}\n` +
    `↩ Reply under this notification — your reply goes straight to the visitor.`;
  const r = await callBotApi<TgMessage>('sendMessage', token, {
    chat_id: ownerChatId,
    text: card,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: { force_reply: true, selective: true },
  });
  if (r.ok && r.result) return { ok: true, messageId: r.result.message_id };
  return { ok: false, error: r.description, retryAfter: r.parameters?.retry_after };
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

export function validateSendText(text: string): string | null {
  if (text.length > TG_SEND_CEILING) return `over ceiling (${TG_SEND_CEILING})`;
  return null;
}

/** Register the per-site webhook with a per-site secret. drop_pending_updates
 *  so deploys never replay old visitor messages. */
export async function setWebhookWithSecret(
  token: string,
  workerHost: string,
  siteKey: string,
  secret: string,
): Promise<TgResponse<boolean>> {
  return callBotApi<boolean>(
    'setWebhook',
    token,
    {
      url: `${workerHost}/api/telegram-webhook/${siteKey}`,
      secret_token: secret,
      allowed_updates: ['message'],
      drop_pending_updates: true,
      max_connections: 40,
    },
  );
}

export async function deleteWebhook(token: string): Promise<TgResponse<boolean>> {
  return callBotApi<boolean>('deleteWebhook', token, { drop_pending_updates: true });
}

/** Bot username lookup for wizard UX (never exposes the token). */
export async function getBotUsername(token: string): Promise<string | null> {
  const r = await callBotApi<{ username: string }>('getMe', token, {});
  return r.ok && r.result ? r.result.username : null;
}

/** The Telegram user carried by a Mini App session, or null when the data is
 *  not Telegram-signed. */
export interface WebAppUser {
  id: number;
  username: string | null;
  first_name: string | null;
}

/** Validate a Telegram Mini App `initData` string (WebApp spec):
 *    secret_key = HMAC-SHA256(key="WebAppData", message=<bot token>)
 *    hash       = HMAC-SHA256(key=secret_key, message=data_check_string)
 *  where data_check_string is every field except `hash`, sorted by key, as
 *  `key=value` lines joined with \n. The signature key IS the shared bot
 *  token, so no new secret exists to manage. Freshness: auth_date within the
 *  last 24 h (Mini Apps open fresh data on every launch) and not more than 5
 *  minutes in the future (clock skew). */
export async function validateWebAppInitData(
  botToken: string,
  initData: string,
  nowMs: number = Date.now(),
): Promise<WebAppUser | null> {
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash || hash.length > 128) return null;
  const authDate = Number(params.get('auth_date'));
  if (!Number.isFinite(authDate) || authDate <= 0) return null;
  if (authDate < nowMs / 1000 - 24 * 3600) return null; // stale
  if (authDate > nowMs / 1000 + 300) return null; // far-future (clock skew)

  // data_check_string: ALL received fields except `hash` (the only field that
  // cannot validate itself), sorted by key, `key=value` joined with \n.
  const pairs: string[] = [];
  for (const [k, v] of [...params.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    if (k === 'hash') continue;
    pairs.push(`${k}=${v}`);
  }
  const dataCheckString = pairs.join('\n');

  const enc = new TextEncoder();
  const secretKey = await crypto.subtle.importKey(
    'raw',
    enc.encode('WebAppData'),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const secret = await crypto.subtle.sign('HMAC', secretKey, enc.encode(botToken));
  const hmacKey = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const computed = Array.from(
    new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, enc.encode(dataCheckString))),
    (x) => x.toString(16).padStart(2, '0'),
  ).join('');
  if (!(await timingSafeEqual(computed, hash))) return null;

  let user: { id?: unknown; username?: unknown; first_name?: unknown } = {};
  try {
    user = JSON.parse(params.get('user') ?? '{}') as typeof user;
  } catch {
    return null;
  }
  if (typeof user.id !== 'number' || !Number.isInteger(user.id) || user.id <= 0) return null;
  return {
    id: user.id,
    username: typeof user.username === 'string' ? user.username.slice(0, 64) : null,
    first_name: typeof user.first_name === 'string' ? user.first_name.slice(0, 64) : null,
  };
}
