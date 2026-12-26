// AI-agent install tests (Pass 18) — the "an AI installs the widget" story:
//   AG1  the manifest is readable without auth and defines the contract
//   AG2  agent endpoints reject missing/malformed keys (401)
//   AG3  key lifecycle: owner creates → status shows prefix only → rotate
//        kills the old key → revoke kills the new one
//   AG4  GET site with a key: site_key, snippet (with key + loader), config
//   AG5  PATCH config: strict validation (invalid → 400, not silent)
//   AG6  test-message → a REAL visitor row + outbox row (Telegram unreachable
//        in tests → delivered:false, the parked path)
//   AG7  verify-install: shape + advice on a public URL; private URL → 400
//   AG8  health: owner bound, outbox counts
//   MC1  MCP initialize works WITHOUT a key; tools/list without → -32001
//   MC2  tools/list with key → 7 standby_* tools
//   MC3  tools/call standby_get_site → site_key; configure via MCP → REST sees it
//   MC4  tools/call standby_send_test_message → delivered:false (no TG in tests)
//   MC5  unknown tool → isError result; unknown method → -32601; ping → {}
//   MC6  notifications/initialized → 202 empty; GET /mcp → 405; batch → array
//
// Test-env note (same as every suite): api.telegram.org is unreachable, so
// sends fail with 'network error' — exactly the parked/failure paths.

import { env, exports } from 'cloudflare:workers';
import { describe, it, expect, beforeEach } from 'vitest';

const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;
const SECRET = 'test-shared-secret';
const OWNER = 800;

let ipOctet = 1;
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
    env.DB.prepare(`DELETE FROM api_keys`),
  ]);
});

async function setupBusiness(): Promise<{ userId: string; siteId: string; siteKey: string; ownerCookie: string; apiKey: string }> {
  const reg = await SELF.fetch('https://example.com/api/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
    body: JSON.stringify({ business_name: 'Agent Biz', logo: null, email: null, phone: null, password: 'ag-pass-123' }),
  });
  expect(reg.status).toBe(200);
  const regBody = (await reg.json()) as { ok: boolean; user_id: string; site_id: string };

  // Bind the owner chat on the shared bot (like the real hosted flow).
  await SELF.fetch(sharedUpdate({ fromId: OWNER, chatId: OWNER, text: regBody.user_id }));

  const login = await SELF.fetch('https://example.com/api/mini/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
    body: JSON.stringify({ user_id: regBody.user_id, password: 'ag-pass-123' }),
  });
  expect(login.status).toBe(200);
  const ownerCookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;

  const keyRes = await SELF.fetch('https://example.com/api/mini/apikey', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: ownerCookie },
    body: JSON.stringify({ site_id: regBody.site_id }),
  });
  expect(keyRes.status).toBe(200);
  const keyBody = (await keyRes.json()) as { ok: boolean; api_key: string; prefix: string };

  const site = await env.DB.prepare(`SELECT site_key FROM sites WHERE id = ?`).bind(regBody.site_id).first<{ site_key: string }>();
  return { userId: regBody.user_id, siteId: regBody.site_id, siteKey: site!.site_key, ownerCookie, apiKey: keyBody.api_key };
}

function sharedUpdate(opts: { fromId: number; chatId: number; text: string }): Request {
  return new Request('https://example.com/api/telegram-shared-webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify({
      update_id: Math.floor(Math.random() * 1000000),
      message: {
        message_id: Math.floor(Math.random() * 100000),
        from: { id: opts.fromId, username: `u${opts.fromId}` },
        chat: { id: opts.chatId, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        text: opts.text,
      },
    }),
  });
}

function mcpReq(body: unknown, apiKey?: string): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  return new Request('https://example.com/mcp', { method: 'POST', headers, body: JSON.stringify(body) });
}

const H = (key: string): Record<string, string> => ({ authorization: `Bearer ${key}`, 'content-type': 'application/json' });

describe('AG — agent REST API', () => {
  it('AG1 manifest is public and defines the contract', async () => {
    const res = await SELF.fetch('https://example.com/api/agent/manifest');
    expect(res.status).toBe(200);
    const b = (await res.json()) as { ok: boolean; manifest: { mcp: { url: string }; rest: unknown[]; auth: { key_format: string } } };
    expect(b.ok).toBe(true);
    expect(b.manifest.mcp.url).toContain('/mcp');
    expect(b.manifest.rest.length).toBeGreaterThanOrEqual(6);
    expect(b.manifest.auth.key_format).toContain('sbk_');
  });

  it('AG2 agent endpoints reject missing and malformed keys', async () => {
    await setupBusiness();
    const noAuth = await SELF.fetch('https://example.com/api/agent/v1/site');
    expect(noAuth.status).toBe(401);
    const bad = await SELF.fetch('https://example.com/api/agent/v1/site', { headers: { authorization: 'Bearer sk-ant-whatever' } });
    expect(bad.status).toBe(401);
    const dead = await SELF.fetch('https://example.com/api/agent/v1/site', { headers: { authorization: `Bearer ${'sbk_' + '0'.repeat(64)}` } });
    expect(dead.status).toBe(401);
  });

  it('AG3 key lifecycle: create → status prefix → rotate → revoke', async () => {
    const biz = await setupBusiness();
    // status: prefix only, never the plaintext
    const st = await SELF.fetch('https://example.com/api/mini/apikey?site_id=' + biz.siteId, { headers: { cookie: biz.ownerCookie } });
    const stb = (await st.json()) as { prefix: string; created_at: string | null };
    expect(stb.prefix).toBe(biz.apiKey.slice(0, 14));
    expect(stb.created_at).not.toBeNull();

    // rotate: new key works, old key dies
    const rot = await SELF.fetch('https://example.com/api/mini/apikey', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: biz.ownerCookie },
      body: JSON.stringify({ site_id: biz.siteId }),
    });
    const rotb = (await rot.json()) as { api_key: string };
    expect(rotb.api_key).toMatch(/^sbk_[0-9a-f]{64}$/);
    expect(rotb.api_key).not.toBe(biz.apiKey);
    const oldWorks = await SELF.fetch('https://example.com/api/agent/v1/site', { headers: H(biz.apiKey) });
    expect(oldWorks.status).toBe(401);
    const newWorks = await SELF.fetch('https://example.com/api/agent/v1/site', { headers: H(rotb.api_key) });
    expect(newWorks.status).toBe(200);

    // revoke: both dead
    const rev = await SELF.fetch('https://example.com/api/mini/apikey?site_id=' + biz.siteId, { method: 'DELETE', headers: { cookie: biz.ownerCookie } });
    expect((await rev.json()) as { revoked: boolean }).toMatchObject({ revoked: true });
    const gone = await SELF.fetch('https://example.com/api/agent/v1/site', { headers: H(rotb.api_key) });
    expect(gone.status).toBe(401);
    // D1 never saw the plaintext
    const row = await env.DB.prepare(`SELECT COUNT(*) AS c FROM api_keys`).first<{ c: number }>();
    expect(row!.c).toBe(0);
  });

  it('AG4 GET site returns site_key, snippet and config', async () => {
    const biz = await setupBusiness();
    const res = await SELF.fetch('https://example.com/api/agent/v1/site', { headers: H(biz.apiKey) });
    expect(res.status).toBe(200);
    const b = (await res.json()) as { site_key: string; snippet: string; owner_bound: boolean; config: { greeting: string } };
    expect(b.site_key).toBe(biz.siteKey);
    expect(b.owner_bound).toBe(true);
    expect(b.snippet).toContain(biz.siteKey);
    expect(b.snippet).toContain('/widget.js');
    expect(b.snippet).toContain('window.STANDBY=');
    expect(typeof b.config.greeting).toBe('string');
  });

  it('AG5 PATCH config validates strictly', async () => {
    const biz = await setupBusiness();
    const good = await SELF.fetch('https://example.com/api/agent/v1/site/config', {
      method: 'PATCH',
      headers: H(biz.apiKey),
      body: JSON.stringify({ greeting: 'Hi! Ask us anything.', accent_color: '#FF0066', position: 'bottom-left' }),
    });
    expect(good.status).toBe(200);
    const gb = (await good.json()) as { config: { greeting: string; accent_color: string; position: string } };
    expect(gb.config).toMatchObject({ greeting: 'Hi! Ask us anything.', accent_color: '#FF0066', position: 'bottom-left' });

    const badColor = await SELF.fetch('https://example.com/api/agent/v1/site/config', {
      method: 'PATCH', headers: H(biz.apiKey), body: JSON.stringify({ accent_color: 'blue' }),
    });
    expect(badColor.status).toBe(400);
    const badPos = await SELF.fetch('https://example.com/api/agent/v1/site/config', {
      method: 'PATCH', headers: H(biz.apiKey), body: JSON.stringify({ position: 'center' }),
    });
    expect(badPos.status).toBe(400);
  });

  it('AG6 test-message goes through the REAL flow (row + outbox)', async () => {
    const biz = await setupBusiness();
    const res = await SELF.fetch('https://example.com/api/agent/v1/site/test-message', {
      method: 'POST',
      headers: H(biz.apiKey),
      body: JSON.stringify({ text: 'Install check from the agent' }),
    });
    expect(res.status).toBe(200);
    const b = (await res.json()) as { ok: boolean; delivered: boolean; message_id: string };
    expect(b.ok).toBe(true);
    expect(b.delivered).toBe(false); // api.telegram.org unreachable in tests
    const row = await env.DB.prepare(
      `SELECT role, text, display_name FROM chat_messages c JOIN sessions s ON s.id = c.session_id
       JOIN visitors v ON v.id = s.visitor_id WHERE c.id = ?`,
    ).bind(b.message_id).first<{ role: string; text: string; display_name: string }>();
    expect(row!.role).toBe('visitor');
    expect(row!.text).toBe('Install check from the agent');
    expect(row!.display_name).toBe('AI Agent Check');
    const ob = await env.DB.prepare(`SELECT COUNT(*) AS c FROM pending_notifications WHERE site_id = ?`).bind(biz.siteId).first<{ c: number }>();
    expect(ob!.c).toBe(1);
  });

  it('AG7 verify-install diagnoses pages; private URLs are rejected', async () => {
    const biz = await setupBusiness();
    const priv = await SELF.fetch('https://example.com/api/agent/v1/site/verify-install', {
      method: 'POST', headers: H(biz.apiKey), body: JSON.stringify({ url: 'http://127.0.0.1:8787/' }),
    });
    expect(priv.status).toBe(400);
    const noProto = await SELF.fetch('https://example.com/api/agent/v1/site/verify-install', {
      method: 'POST', headers: H(biz.apiKey), body: JSON.stringify({ url: 'not a url' }),
    });
    expect(noProto.status).toBe(400);
    const res = await SELF.fetch('https://example.com/api/agent/v1/site/verify-install', {
      method: 'POST', headers: H(biz.apiKey), body: JSON.stringify({ url: 'https://example.com/' }),
    });
    expect(res.status).toBe(200);
    const b = (await res.json()) as {
      url: string;
      checks: { loader_tag_present: boolean; config_present: boolean; site_key_present: boolean };
      advice: string[];
    };
    expect(b.url).toBe('https://example.com/');
    expect(typeof b.checks.loader_tag_present).toBe('boolean');
    expect(Array.isArray(b.advice)).toBe(true);
    expect(b.advice.length).toBeGreaterThan(0); // example.com has no widget — advice fires
  });

  it('AG8 health reports binding and outbox truthfully', async () => {
    const biz = await setupBusiness();
    const res = await SELF.fetch('https://example.com/api/agent/v1/site/health', { headers: H(biz.apiKey) });
    expect(res.status).toBe(200);
    const b = (await res.json()) as { owner_bound: boolean; telegram_linked: boolean; outbox: { pending: number; parked: number }; last_visitor_message: unknown };
    expect(b.owner_bound).toBe(true);
    expect(b.telegram_linked).toBe(true);
    expect(b.outbox).toEqual({ pending: 0, parked: 0 });
    expect(b.last_visitor_message).toBeNull();
  });
});

describe('MC — MCP server on /mcp', () => {
  it('MC1 initialize without a key works; tools/list without → -32001', async () => {
    const init = await SELF.fetch(mcpReq({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }));
    expect(init.status).toBe(200);
    const ib = (await init.json()) as { result: { protocolVersion: string; serverInfo: { name: string } } };
    expect(ib.result.protocolVersion).toBe('2025-03-26'); // echo of the client's version
    expect(ib.result.serverInfo.name).toBe('standby');

    const tools = await SELF.fetch(mcpReq({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    expect(tools.status).toBe(200);
    const tb = (await tools.json()) as { error: { code: number } };
    expect(tb.error.code).toBe(-32001);
  });

  it('MC2 tools/list with a key exposes the 7 standby_* tools', async () => {
    const biz = await setupBusiness();
    const res = await SELF.fetch(mcpReq({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, biz.apiKey));
    expect(res.status).toBe(200);
    const b = (await res.json()) as { result: { tools: Array<{ name: string }> } };
    const names = b.result.tools.map((t) => t.name);
    expect(names).toEqual([
      'standby_get_manifest', 'standby_get_site', 'standby_get_snippet', 'standby_configure_widget',
      'standby_send_test_message', 'standby_check_install', 'standby_health',
    ]);
  });

  it('MC3 tools/call get_site → site_key; configure via MCP lands in D1', async () => {
    const biz = await setupBusiness();
    const site = await SELF.fetch(mcpReq({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'standby_get_site', arguments: {} } }, biz.apiKey));
    const sb = (await site.json()) as { result: { content: Array<{ type: string; text: string }>; isError: boolean } };
    expect(sb.result.isError).toBe(false);
    expect(sb.result.content[0]!.type).toBe('text');
    const payload = JSON.parse(sb.result.content[0]!.text) as { site_key: string; snippet: string };
    expect(payload.site_key).toBe(biz.siteKey);
    expect(payload.snippet).toContain(biz.siteKey);

    const cfg = await SELF.fetch(mcpReq({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'standby_configure_widget', arguments: { greeting: 'Welcome! We reply in minutes.' } },
    }, biz.apiKey));
    const cb = (await cfg.json()) as { result: { isError: boolean } };
    expect(cb.result.isError).toBe(false);
    const row = await env.DB.prepare(`SELECT greeting FROM site_configs WHERE site_id = ?`).bind(biz.siteId).first<{ greeting: string }>();
    expect(row!.greeting).toBe('Welcome! We reply in minutes.');
  });

  it('MC4 tools/call send_test_message → real row, delivered:false', async () => {
    const biz = await setupBusiness();
    const res = await SELF.fetch(mcpReq({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'standby_send_test_message', arguments: { text: 'MCP install check' } },
    }, biz.apiKey));
    const b = (await res.json()) as { result: { content: Array<{ text: string }>; isError: boolean } };
    expect(b.result.isError).toBe(false);
    const payload = JSON.parse(b.result.content[0]!.text) as { delivered: boolean; message_id: string };
    expect(payload.delivered).toBe(false);
    const row = await env.DB.prepare(`SELECT text FROM chat_messages WHERE id = ?`).bind(payload.message_id).first<{ text: string }>();
    expect(row!.text).toBe('MCP install check');
  });

  it('MC5 unknown tool → isError; unknown method → -32601; ping → {}', async () => {
    const biz = await setupBusiness();
    const tool = await SELF.fetch(mcpReq({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'standby_delete_everything' } }, biz.apiKey));
    const tb = (await tool.json()) as { result: { isError: boolean } };
    expect(tb.result.isError).toBe(true);

    const method = await SELF.fetch(mcpReq({ jsonrpc: '2.0', id: 2, method: 'resources/list' }, biz.apiKey));
    const mb = (await method.json()) as { error: { code: number } };
    expect(mb.error.code).toBe(-32601);

    const ping = await SELF.fetch(mcpReq({ jsonrpc: '2.0', id: 3, method: 'ping' }, biz.apiKey));
    expect(((await ping.json()) as { result: Record<string, unknown> }).result).toEqual({});
  });

  it('MC6 notification → 202; GET → 405; batch → array response', async () => {
    await setupBusiness();
    const note = await SELF.fetch(mcpReq({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    expect(note.status).toBe(202);
    expect(await note.text()).toBe('');

    const get = await SELF.fetch('https://example.com/mcp');
    expect(get.status).toBe(405);

    const batch = await SELF.fetch(mcpReq([
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', id: 2, method: 'initialize', params: {} },
    ]));
    const arr = (await batch.json()) as unknown[];
    expect(Array.isArray(arr)).toBe(true);
    expect(arr.length).toBe(2);
    expect((arr[0] as { id: number }).id).toBe(1);
  });
});
