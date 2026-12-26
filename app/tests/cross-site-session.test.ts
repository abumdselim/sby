// Cross-site visitor sessions (Pass 24):
//   XS1  a chat send with NO cookie → the response carries a signed token;
//        poll, rate and media upload then work with ONLY the
//        X-Standby-Session header (the outside-origin iframe case)
//   XS2  bootstrap with only the header token restores the same history —
//        the "reload / visitor navigated to another page" case
//   XS3  tampered token, expired token, wrong-site token → "no session"
//        everywhere (generic 401/404), never a 500, no data leak
//   XS4  a raw unsigned session_id of an EXISTING session in POST /api/chat
//        does NOT attach: a fresh session is born and the original
//        transcript is untouched (the bearer-credential hole is closed)
//   XS5  /api/ws with the signed st= connects (101 + hello); with a raw
//        session_id only → 404 no session
//   XS6  the cookie path still works exactly as before; its attributes now
//        carry SameSite=None + Partitioned (+ Path=/api/, HttpOnly, Secure)
//
// The token is `sid.exp.sig` — HMAC-SHA256(MASTER_SECRET, `stok:sid:siteId:exp`)
// truncated to 32 hex, verified site-bound with a constant-time compare
// (src/lib/visitorSession.ts). Zero D1/KV writes anywhere in this flow.

import { env, exports } from 'cloudflare:workers';
import { describe, it, expect, beforeEach } from 'vitest';
import { hmacHex } from '../src/lib/crypto';
import { SESSION_TTL_MS } from '../src/lib/visitorSession';

const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;
const SECRET = 'test-shared-secret';
let ownerSeq = 940;
let ipOctet = 1;
const nextIp = (): string => `203.0.113.${ipOctet++ % 200 + 5}`;
const nextLoginIp = (): string => `198.51.100.${ipOctet++ % 200 + 5}`;

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM chat_messages`),
    env.DB.prepare(`DELETE FROM sessions`),
    env.DB.prepare(`DELETE FROM visitors`),
    env.DB.prepare(`DELETE FROM pending_notifications`),
    env.DB.prepare(`DELETE FROM processed_updates`),
    env.DB.prepare(`DELETE FROM sites`),
    env.DB.prepare(`DELETE FROM site_configs`),
    env.DB.prepare(`DELETE FROM admin_users`),
    env.DB.prepare(`DELETE FROM login_tokens`),
    env.DB.prepare(`DELETE FROM owner_quotas`),
    env.DB.prepare(`DELETE FROM message_stats`),
    env.DB.prepare(`DELETE FROM accounts`),
    env.DB.prepare(`DELETE FROM team_members`),
    env.DB.prepare(`DELETE FROM team_invites`),
    env.DB.prepare(`DELETE FROM message_anchors`),
    env.DB.prepare(`DELETE FROM quota_notices`),
    env.DB.prepare(`DELETE FROM media_assets`),
    env.DB.prepare(`DELETE FROM site_storage`),
    env.DB.prepare(`DELETE FROM report_jobs`),
    env.DB.prepare(`DELETE FROM chat_ratings`),
  ]);
});

async function setupSite(name = 'Cross Site Biz'): Promise<{ siteId: string; siteKey: string }> {
  const OWNER = ownerSeq++;
  const reg = await SELF.fetch('https://example.com/api/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
    body: JSON.stringify({ business_name: name, logo: null, email: null, phone: null, password: 'xs-pass-123' }),
  });
  expect(reg.status).toBe(200);
  const regBody = (await reg.json()) as { ok: boolean; site_id: string };
  // claim via the shared bot (text = user id)
  const userId = await env.DB.prepare(`SELECT user_id FROM accounts WHERE site_id = ?`).bind(regBody.site_id).first<{ user_id: string }>();
  await SELF.fetch(sharedUpdate({ fromId: OWNER, chatId: OWNER, text: userId!.user_id }));
  const site = await env.DB.prepare(`SELECT site_key FROM sites WHERE id = ?`).bind(regBody.site_id).first<{ site_key: string }>();
  return { siteId: regBody.site_id, siteKey: site!.site_key };
}

function sharedUpdate(opts: { fromId: number; chatId: number; text?: string }): Request {
  return new Request('https://example.com/api/telegram-shared-webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify({
      update_id: Math.floor(Math.random() * 100000000),
      message: {
        message_id: Math.floor(Math.random() * 100000),
        from: { id: opts.fromId, username: `u${opts.fromId}` },
        chat: { id: opts.chatId, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        text: opts.text ?? 'hi',
      },
    }),
  });
}

const png1x1 = (): Uint8Array =>
  new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
    0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 10, 0x49, 0x44, 0x41, 0x54,
    0x78, 0x9c, 0x63, 0, 1, 0, 0, 5, 0, 1, 0x0d, 0x0a, 0x2d, 0xb4, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

/** A valid token for a session on siteId — same construction as the server. */
async function signToken(sessionId: string, siteId: string, expSeconds?: number): Promise<string> {
  const exp = expSeconds ?? Math.floor((Date.now() + SESSION_TTL_MS) / 1000);
  const sig = (await hmacHex(env.MASTER_SECRET as string, `stok:${sessionId}:${siteId}:${exp}`)).slice(0, 32);
  return `${sessionId}.${exp}.${sig}`;
}

interface ChatResp { ok: boolean; session_id?: string; session_token?: string; message_id?: string }
interface BootResp { ok: boolean; session_id?: string | null; session_token?: string; history?: Array<{ id: string; role: string; text: string | null }> }

describe('XS — cross-site visitor sessions (Pass 24)', () => {
  it('XS1 chat send with no cookie → token in the response; poll/rate/media work with the header only', async () => {
    const biz = await setupSite();

    // First send: no cookie, no header, no body session id — pure birth.
    const send = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ site_key: biz.siteKey, client_message_id: 'xs1-a', text: 'hello from another origin' }),
    });
    expect(send.status).toBe(200);
    const b = (await send.json()) as ChatResp;
    expect(b.ok).toBe(true);
    expect(b.session_id).toBeTruthy();
    expect(b.session_token).toMatch(/^[A-Za-z0-9_-]{8,64}\.\d{1,14}\.[0-9a-f]{32}$/);
    const token = b.session_token!;
    const sid = b.session_id!;

    // Poll with ONLY the header (no cookie) — the exact broken case from the
    // outside-origin report.
    const poll = await SELF.fetch(`https://example.com/api/chat/poll?site_key=${encodeURIComponent(biz.siteKey)}&after=`, {
      headers: { 'x-standby-session': token, 'cf-connecting-ip': nextIp() },
    });
    expect(poll.status).toBe(200);
    const pb = (await poll.json()) as { ok: boolean; messages: Array<{ text: string | null }> };
    expect(pb.ok).toBe(true);
    expect(pb.messages.some((m) => m.text === 'hello from another origin')).toBe(true);

    // Rate with ONLY the header.
    const rate = await SELF.fetch('https://example.com/api/chat/rate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-standby-session': token, 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ site_key: biz.siteKey, rating: 1 }),
    });
    expect(rate.status).toBe(200);

    // Media upload with ONLY the header.
    const up = await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(biz.siteKey)}&kind=photo&w=1&h=1`, {
      method: 'POST',
      headers: { 'content-type': 'image/png', 'x-standby-session': token, 'cf-connecting-ip': nextIp() },
      body: png1x1(),
    });
    expect(up.status).toBe(200);
    const ub = (await up.json()) as { media_id: string };
    expect(ub.media_id).toMatch(/^[0-9a-f]{32}$/);
    void sid;
  });

  it('XS2 bootstrap with only the header token restores history (the reload case)', async () => {
    const biz = await setupSite();

    // Birth: two messages.
    const s1 = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ site_key: biz.siteKey, client_message_id: 'xs2-a', text: 'first message' }),
    });
    const first = (await s1.json()) as ChatResp;
    const token = first.session_token!;
    await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-standby-session': token, 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ site_key: biz.siteKey, client_message_id: 'xs2-b', text: 'second message' }),
    });

    // Reload: bootstrap with ONLY the token (no cookie jar in a third-party
    // iframe) → the same conversation comes back.
    const boot = await SELF.fetch(`https://example.com/api/chat/bootstrap?site_key=${encodeURIComponent(biz.siteKey)}`, {
      headers: { 'x-standby-session': token, 'cf-connecting-ip': nextIp() },
    });
    expect(boot.status).toBe(200);
    const bb = (await boot.json()) as BootResp;
    expect(bb.ok).toBe(true);
    expect(bb.session_id).toBe(first.session_id);
    expect(bb.session_token).toMatch(/^[A-Za-z0-9_-]{8,64}\.\d{1,14}\.[0-9a-f]{32}$/); // sliding expiry, same session
    const texts = (bb.history ?? []).map((m) => m.text);
    expect(texts).toContain('first message');
    expect(texts).toContain('second message');
  });

  it('XS3 tampered / expired / wrong-site token → no session, generic, never a 500', async () => {
    const biz = await setupSite();
    const bizB = await setupSite('Cross Site B');
    const sessionId = crypto.randomUUID();
    const good = await signToken(sessionId, biz.siteId);

    const tampered = good.replace(/.$/, (c) => (c === '0' ? '1' : '0'));
    const expired = await signToken(sessionId, biz.siteId, Math.floor(Date.now() / 1000) - 60);

    // poll (404 no session — the same generic answer as before)
    for (const tok of [tampered, expired, 'garbage', `${sessionId}.${Math.floor(Date.now() / 1000) + 999999}.deadbeef`]) {
      const r = await SELF.fetch(`https://example.com/api/chat/poll?site_key=${encodeURIComponent(biz.siteKey)}&after=`, {
        headers: { 'x-standby-session': tok, 'cf-connecting-ip': nextIp() },
      });
      expect(r.status).toBe(404);
      const body = (await r.json()) as { error: { code: string } };
      expect(body.error.code).toBe('not_found');
    }

    // media upload → 401 no session
    const up = await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(biz.siteKey)}&kind=photo`, {
      method: 'POST',
      headers: { 'content-type': 'image/png', 'x-standby-session': tampered, 'cf-connecting-ip': nextIp() },
      body: png1x1(),
    });
    expect(up.status).toBe(401);

    // rate → 401 no session
    const rate = await SELF.fetch('https://example.com/api/chat/rate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-standby-session': expired, 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ site_key: biz.siteKey, rating: -1 }),
    });
    expect(rate.status).toBe(401);

    // A token signed for site B is worthless on site A (site-bound HMAC).
    const foreign = await signToken(sessionId, bizB.siteId);
    const fp = await SELF.fetch(`https://example.com/api/chat/poll?site_key=${encodeURIComponent(biz.siteKey)}&after=`, {
      headers: { 'x-standby-session': foreign, 'cf-connecting-ip': nextIp() },
    });
    expect(fp.status).toBe(404);

    // bootstrap with a bad token → NO restore, no history leak: the response
    // provisions a FRESH session (empty history), status stays 200.
    const boot = await SELF.fetch(`https://example.com/api/chat/bootstrap?site_key=${encodeURIComponent(biz.siteKey)}`, {
      headers: { 'x-standby-session': tampered, 'cf-connecting-ip': nextIp() },
    });
    expect(boot.status).toBe(200);
    const bb = (await boot.json()) as BootResp;
    expect(bb.session_id).not.toBe(sessionId);
    expect((bb.history ?? []).length).toBe(0);
    expect(bb.session_id).toBeTruthy(); // fresh provision for a clean start
  });

  it('XS4 a raw unsigned session_id of an EXISTING session never attaches — a fresh session is born', async () => {
    const biz = await setupSite();

    // Birth a session with one message.
    const s1 = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ site_key: biz.siteKey, client_message_id: 'xs4-a', text: 'original message' }),
    });
    const orig = (await s1.json()) as ChatResp;
    const origSid = orig.session_id!;

    // The hijack attempt: the raw id of the EXISTING session, unsigned.
    const s2 = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ site_key: biz.siteKey, session_id: origSid, client_message_id: 'xs4-b', text: 'hijack attempt' }),
    });
    expect(s2.status).toBe(200); // no error, no oracle
    const second = (await s2.json()) as ChatResp;
    expect(second.session_id).toBeTruthy();
    expect(second.session_id).not.toBe(origSid); // a NEW session was born instead
    expect(second.session_token).toBeTruthy();

    // The original transcript is untouched — the hijacked text is elsewhere.
    const origRows = await env.DB.prepare(`SELECT text FROM chat_messages WHERE session_id = ? ORDER BY created_at`).bind(origSid).all<{ text: string }>();
    expect(origRows.results.map((r) => r.text)).toEqual(['original message']);
    const newRows = await env.DB.prepare(`SELECT text FROM chat_messages WHERE session_id = ?`).bind(second.session_id!).all<{ text: string }>();
    expect(newRows.results.map((r) => r.text)).toEqual(['hijack attempt']);

    // True birth by raw id STILL WORKS (an old cached widget's first send):
    // a fresh id with no row is accepted as a new session.
    const freshId = crypto.randomUUID();
    const s3 = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ site_key: biz.siteKey, session_id: freshId, client_message_id: 'xs4-c', text: 'old widget first send' }),
    });
    expect(s3.status).toBe(200);
    const third = (await s3.json()) as ChatResp;
    expect(third.session_id).toBe(freshId);
  });

  it('XS5 /api/ws with the signed st= passes the gate; a raw session_id only → 404', async () => {
    const biz = await setupSite();

    // Birth a real session (the WS only upgrades for an existing row).
    const s1 = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ site_key: biz.siteKey, client_message_id: 'xs5-a', text: 'hello' }),
    });
    const first = (await s1.json()) as ChatResp;
    const token = first.session_token!;
    const sid = first.session_id!;

    // Raw session_id without token/cookie → the same generic 404 as today.
    const raw = await SELF.fetch(`https://example.com/api/ws?session_id=${encodeURIComponent(sid)}&site_key=${encodeURIComponent(biz.siteKey)}`, {
      headers: { upgrade: 'websocket' },
    });
    expect(raw.status).toBe(404);
    const rb = (await raw.json()) as { error: { code: string } };
    expect(rb.error.code).toBe('not_found');

    // Nothing at all → 404.
    const none = await SELF.fetch(`https://example.com/api/ws?site_key=${encodeURIComponent(biz.siteKey)}`, { headers: { upgrade: 'websocket' } });
    expect(none.status).toBe(404);

    // Signed st= + existing session → the upgrade passes the gate (101).
    const ws = await SELF.fetch(`https://example.com/api/ws?st=${encodeURIComponent(token)}&site_key=${encodeURIComponent(biz.siteKey)}`, {
      headers: { upgrade: 'websocket' },
    });
    expect(ws.status).toBe(101);
    const socket = (ws as unknown as { webSocket?: { accept(): void; addEventListener(t: string, cb: (ev: unknown) => void, o?: { once: boolean }): void; close(c?: number): void } }).webSocket;
    expect(socket).toBeTruthy();
    socket!.accept();
    const hello = await new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve(''), 2000);
      socket!.addEventListener('message', (ev) => { clearTimeout(timer); resolve(String((ev as MessageEvent).data)); }, { once: true });
    });
    expect(hello).toContain('"type":"hello"');
    socket!.close(1000);
  });

  it('XS6 the cookie path still works; the cookie now carries SameSite=None + Partitioned + Path=/api/', async () => {
    const biz = await setupSite();

    // Provisioning bootstrap: fresh visitor gets BOTH the cookie and the token.
    const boot = await SELF.fetch(`https://example.com/api/chat/bootstrap?site_key=${encodeURIComponent(biz.siteKey)}`, {
      headers: { 'cf-connecting-ip': nextIp() },
    });
    expect(boot.status).toBe(200);
    const bb = (await boot.json()) as BootResp;
    expect(bb.session_id).toBeTruthy(); // provisioned in the JSON (Pass 24 first-send fix)
    expect(bb.session_token).toBeTruthy();

    const setCookie = boot.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('standby_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=None');
    expect(setCookie).toContain('Partitioned');
    expect(setCookie).toContain('Path=/api/');

    // The cookie still authenticates a send (regression: same-site embeds).
    const cookie = setCookie.split(';')[0]!;
    const send = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ site_key: biz.siteKey, client_message_id: 'xs6-a', text: 'cookie path' }),
    });
    expect(send.status).toBe(200);
    const sb = (await send.json()) as ChatResp;
    expect(sb.session_id).toBe(bb.session_id); // the cookie's provisioned session was born

    // …and the restored bootstrap with that cookie returns the same history.
    const boot2 = await SELF.fetch(`https://example.com/api/chat/bootstrap?site_key=${encodeURIComponent(biz.siteKey)}`, {
      headers: { cookie, 'cf-connecting-ip': nextIp() },
    });
    const bb2 = (await boot2.json()) as BootResp;
    expect(bb2.session_id).toBe(bb.session_id);
    expect((bb2.history ?? []).some((m) => m.text === 'cookie path')).toBe(true);
  });
});
