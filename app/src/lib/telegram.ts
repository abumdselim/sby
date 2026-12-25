// Standby — Telegram Bot API client. All outbound Telegram calls go through
// callBotApi; no direct fetch to api.telegram.org anywhere else in the repo.
// Tokens appear only as parameters and are redacted (first6+last4) in any
// preview. The webhook secret never appears in any log line.

export interface TgResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
}

export interface TgMessage {
  message_id: number;
  from?: { id: number; first_name?: string; username?: string };
  chat: { id: number; type: string };
  date: number;
  text?: string;
  reply_to_message?: { message_id: number };
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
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
): Promise<{ ok: boolean; messageId?: number; error?: string; retryAfter?: number }> {
  const name = escapeHtml(visitorName || 'Visitor');
  const when = escapeHtml(sentAt.slice(11, 16)); // HH:MM UTC
  const page = pageUrl ? ` · ${escapeHtml(truncate(pageUrl, 40))}` : '';
  const body = escapeHtml(truncate(text, 200));
  const card =
    `<b>${name}</b> (${when} UTC${page})\n` +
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
