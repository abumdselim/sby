// Standby — the AI-agent install API (Pass 18). Any coding agent (Cursor,
// Claude Code, Copilot, a script with curl) can install and configure the
// widget end-to-end with a Bearer API key:
//   GET  /api/agent/manifest             → the full machine-readable spec (no auth)
//   GET  /api/agent/v1/site              → site + config + snippet + health
//   GET  /api/agent/v1/site/snippet      → the exact embed HTML + steps
//   PATCH /api/agent/v1/site/config      → greeting / color / position / offline
//   POST /api/agent/v1/site/test-message → a REAL visitor message (Telegram fires)
//   POST /api/agent/v1/site/verify-install → fetch the customer's page, diagnose
//   GET  /api/agent/v1/site/health       → delivery health
// The MCP server (/mcp) calls the same functions — one implementation, two
// transports. Keys: one per account, `sbk_…`, HMAC-hashed in D1 (0013).

import type { Env, SiteRow, SiteConfigRow } from '../lib/types';
import { ApiError, nowIso } from '../lib/types';
import { API_KEY_RE, hashApiKey } from '../lib/apikey';
import { sanitizeText } from '../lib/sanitize';
import { checkLimits } from '../lib/ratelimit';
import type { RateLimiter } from '../lib/ratelimit';
import { insertVisitorMessage, lookupSite, lookupConfig } from './chatApi';

const HOST_FALLBACK = 'https://try.standby.im';
export const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id',
  'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'access-control-max-age': '86400',
};

function jsonCors(data: Record<string, unknown>, status = 200): Response {
  return Response.json(data, { status, headers: { ...CORS_HEADERS } });
}

/** Agent rate limits live in the same DOs as everything else. */
async function limitOrThrow(env: Env, ctx: AgentCtx, name: string, limit: number, windowMs: number): Promise<void> {
  const stub = env.IP_GUARD.get(env.IP_GUARD.idFromName(`agent:${ctx.keyHash}`)) as unknown as RateLimiter;
  const r = await checkLimits(stub, name, [{ limit, windowMs }]);
  if (!r.allowed) throw new ApiError(429, 'rate_limited', `rate limit: ${limit}/${Math.round(windowMs / 3600000)}h for ${name}`, r.retryAfterMs);
}

// ---- key authentication ----

export interface AgentCtx {
  accountId: string;
  userId: string;
  businessName: string;
  plan: 'free' | 'premium';
  keyId: string;
  keyHash: string;
  site: SiteRow;
  cfg: SiteConfigRow;
}

/** Bearer `sbk_…` → account → its site + config. Throws 401 on any miss. */
export async function requireAgentCtx(request: Request, env: Env): Promise<AgentCtx> {
  const auth = request.headers.get('authorization') ?? '';
  const m = /^Bearer\s+(sbk_[0-9a-f]{64})$/i.exec(auth.trim());
  if (!m) throw new ApiError(401, 'unauthorized', 'missing or malformed API key — expected `Authorization: Bearer sbk_…` (generate one in the Mini App Team tab or /install/)');
  const keyHash = await hashApiKey(env.MASTER_SECRET, m[1]!.toLowerCase());
  const row = await env.DB.prepare(
    `SELECT k.id AS key_id, k.last_used_at, a.id AS account_id, a.user_id, a.business_name, a.plan, a.site_id
     FROM api_keys k JOIN accounts a ON a.id = k.account_id WHERE k.key_hash = ?`,
  )
    .bind(keyHash)
    .first<{ key_id: string; last_used_at: string | null; account_id: string; user_id: string; business_name: string; plan: 'free' | 'premium'; site_id: string }>();
  if (!row) throw new ApiError(401, 'unauthorized', 'unknown API key (revoked or rotated?)');
  const site = await lookupSiteById(env, row.site_id);
  if (!site || !site.is_active) throw new ApiError(404, 'not_found', 'site gone');
  const cfg = await lookupConfig(env, site.id);
  // Last-used timestamp: at most one D1 write per hour per key.
  if (!row.last_used_at || Date.parse(row.last_used_at) < Date.now() - 3_600_000) {
    await env.DB.prepare(`UPDATE api_keys SET last_used_at = ? WHERE id = ?`).bind(nowIso(), row.key_id).run();
  }
  return {
    accountId: row.account_id,
    userId: row.user_id,
    businessName: row.business_name,
    plan: row.plan,
    keyId: row.key_id,
    keyHash,
    site,
    cfg,
  };
}

async function lookupSiteById(env: Env, siteId: string): Promise<SiteRow | null> {
  return env.DB.prepare(`SELECT * FROM sites WHERE id = ?`).bind(siteId).first<SiteRow>();
}

// ---- snippet ----

/** The exact embed HTML for a customer site. baseUrl is REQUIRED for
 *  third-party origins (the loader falls back to same-origin paths). */
export function buildSnippet(env: Env, siteKey: string, cfg?: { accent_color?: string; position?: string }): string {
  const host = env.WORKER_HOST || HOST_FALLBACK;
  const color = cfg?.accent_color || '#1B7CF7';
  const position = cfg?.position || 'bottom-right';
  return (
    `<script>window.STANDBY={siteKey:"${siteKey}",baseUrl:"${host}",color:"${color}",position:"${position}"};</script>\n` +
    `<script src="${host}/widget.js" defer></script>`
  );
}

// ---- shared operations (REST + MCP) ----

export async function agentGetSite(env: Env, ctx: AgentCtx): Promise<Record<string, unknown>> {
  const health = await agentHealth(env, ctx);
  return jsonRecord({
    ok: true,
    site_key: ctx.site.site_key,
    business_name: ctx.businessName,
    plan: ctx.plan,
    user_id: ctx.userId,
    owner_bound: ctx.site.owner_chat_id !== null,
    bot_mode: ctx.site.is_shared ? 'shared' : 'own_bot',
    config: configRecord(ctx.cfg),
    snippet: buildSnippet(env, ctx.site.site_key, ctx.cfg),
    health,
  });
}

export async function agentGetSnippet(env: Env, ctx: AgentCtx): Promise<Record<string, unknown>> {
  const host = env.WORKER_HOST || HOST_FALLBACK;
  return jsonRecord({
    ok: true,
    site_key: ctx.site.site_key,
    snippet: buildSnippet(env, ctx.site.site_key, ctx.cfg),
    install_steps: [
      'Paste the snippet at the END of <body> on every page of the customer site (or the single shared layout/partial).',
      'The snippet works with plain HTML, React/Vue/Angular templates, WordPress footer, Shopify theme.liquid, etc. — it is plain <script>, no build step.',
      'Never load /widget.js twice on one page; keep the window.STANDBY line exactly once, BEFORE the loader script tag.',
      `Check the finished page: ${host}/widget/ must open inside the panel when the launcher is clicked.`,
    ],
    next_step: `POST ${env.WORKER_HOST || HOST_FALLBACK}/api/agent/v1/site/verify-install with {"url":"<customer site url>"} until all checks pass`,
  });
}

/** Strict validation (agents prefer explicit errors over silent fallbacks —
 *  this deliberately differs from the dashboard endpoint, which ignores
 *  invalid fields). */
export async function agentPatchConfig(env: Env, ctx: AgentCtx, body: Record<string, unknown> | null): Promise<Record<string, unknown>> {
  await limitOrThrow(env, ctx, 'config', 30, 60_000);
  const b = body ?? {};
  let greeting = ctx.cfg.greeting;
  let accent = ctx.cfg.accent_color;
  let position = ctx.cfg.position;
  let offline = ctx.cfg.offline_hours;
  let isActive = ctx.cfg.is_active;

  if ('greeting' in b) {
    if (typeof b.greeting !== 'string' || b.greeting.length > 200) throw new ApiError(400, 'bad_request', 'greeting must be a string ≤200 chars');
    greeting = b.greeting;
  }
  if ('accent_color' in b) {
    if (typeof b.accent_color !== 'string' || !/^#[0-9A-Fa-f]{6}$/.test(b.accent_color)) throw new ApiError(400, 'bad_request', 'accent_color must match #RRGGBB');
    accent = b.accent_color;
  }
  if ('position' in b) {
    if (b.position !== 'bottom-left' && b.position !== 'bottom-right') throw new ApiError(400, 'bad_request', 'position must be "bottom-left" or "bottom-right"');
    position = b.position;
  }
  if ('offline_hours' in b) {
    if (b.offline_hours !== null && (typeof b.offline_hours !== 'string' || !/^\d{2}:\d{2}-\d{2}:\d{2}$/.test(b.offline_hours))) {
      throw new ApiError(400, 'bad_request', 'offline_hours must be null or "HH:MM-HH:MM" (UTC)');
    }
    offline = b.offline_hours;
  }
  if ('is_active' in b) {
    if (typeof b.is_active !== 'boolean') throw new ApiError(400, 'bad_request', 'is_active must be a boolean');
    isActive = b.is_active ? 1 : 0;
  }

  await env.DB.prepare(
    `UPDATE site_configs SET greeting = ?, accent_color = ?, position = ?, offline_hours = ?, is_active = ? WHERE site_id = ?`,
  )
    .bind(greeting, accent, position, offline, isActive, ctx.site.id)
    .run();
  const fresh = await lookupConfig(env, ctx.site.id);
  return jsonRecord({ ok: true, config: configRecord(fresh), snippet: buildSnippet(env, ctx.site.site_key, fresh), note: 'snippet changed if color/position changed — re-inject it on the customer site' });
}

/** A REAL visitor message through the real commit→notify→outbox flow. The
 *  owner sees it on Telegram exactly like a visitor's message. */
export async function agentTestMessage(env: Env, ctx: AgentCtx, body: Record<string, unknown> | null): Promise<Record<string, unknown>> {
  await limitOrThrow(env, ctx, 'test_message', 5, 3_600_000);
  const b = body ?? {};
  const text = sanitizeText(typeof b.text === 'string' ? b.text : '').slice(0, 500);
  if (!text) throw new ApiError(400, 'bad_request', 'text must be a non-empty string ≤500 chars');
  const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim().slice(0, 60) : 'AI Agent Check';
  const r = await insertVisitorMessage(env, ctx.site, ctx.cfg, {
    sessionId: crypto.randomUUID().replace(/-/g, ''),
    text,
    clientMessageId: null,
    name,
    email: null,
    phone: null,
    pageUrl: typeof b.page_url === 'string' ? b.page_url.slice(0, 300) : null,
    mediaId: null,
    notify: true,
  });
  return jsonRecord({
    ok: true,
    delivered: r.notified,
    message_id: r.messageId,
    note: r.notified
      ? 'delivered to the owner chat on Telegram — check the phone; reply under the card to answer the visitor'
      : 'Telegram not reachable / owner not claimed yet — the outbox retries every minute for 24h',
  });
}

/** Fetch the customer's page and diagnose the install. One subrequest. */
export async function agentCheckInstall(env: Env, ctx: AgentCtx, rawUrl: unknown): Promise<Record<string, unknown>> {
  await limitOrThrow(env, ctx, 'verify_install', 10, 3_600_000);
  if (typeof rawUrl !== 'string') throw new ApiError(400, 'bad_request', 'url (string) required');
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new ApiError(400, 'bad_request', 'invalid url');
  }
  if (!/^https?:$/.test(u.protocol)) throw new ApiError(400, 'bad_request', 'url must be http(s)');
  if (!isPublicHost(u.hostname)) throw new ApiError(400, 'bad_request', 'private/localhost urls are not allowed');

  let res: Response;
  try {
    res = await fetch(u.toString(), { redirect: 'follow', headers: { 'user-agent': 'StandbyInstallChecker/1.0 (+https://try.standby.im)' } });
  } catch (e) {
    return jsonRecord({ ok: false, url: u.toString(), checks: { page_reachable: false }, advice: ['the page could not be fetched — check DNS/HTTPS', String(e).slice(0, 200)] });
  }
  const html = (await res.text()).slice(0, 2_000_000);
  const siteKey = ctx.site.site_key;
  const checks = {
    page_reachable: res.ok,
    http_status: res.status,
    loader_tag_present: /<script[^>]+src=["'][^"']*\/widget\.js["']/.test(html),
    config_present: /window\.STANDBY\s*=/.test(html),
    site_key_present: html.includes(siteKey),
  };
  const advice: string[] = [];
  if (!checks.page_reachable) advice.push('the page did not return 200 — verify the URL');
  if (!checks.loader_tag_present) advice.push('the /widget.js <script> tag is missing — inject the snippet before </body>');
  if (!checks.config_present) advice.push('window.STANDBY={siteKey:…} is missing — it must come BEFORE the loader tag');
  if (!checks.site_key_present) advice.push(`site_key ${siteKey} not found in the page — make sure the snippet is on THIS url (www/non-www and trailing slashes matter)`);
  if (checks.loader_tag_present && checks.config_present && checks.site_key_present) advice.push('install looks correct — finish with a test-message and watch the owner chat');
  return jsonRecord({ ok: checks.loader_tag_present && checks.config_present && checks.site_key_present, url: u.toString(), checks, advice });
}

export async function agentHealth(env: Env, ctx: AgentCtx): Promise<Record<string, unknown>> {
  const outbox = await env.DB.prepare(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN attempts >= 12 THEN 1 ELSE 0 END) AS parked FROM pending_notifications WHERE site_id = ?`,
  )
    .bind(ctx.site.id)
    .first<{ total: number; parked: number | null }>();
  const last24 = await env.DB.prepare(
    `SELECT COUNT(*) AS c FROM chat_messages WHERE site_id = ? AND role = 'visitor' AND created_at > ?`,
  )
    .bind(ctx.site.id, new Date(Date.now() - 86_400_000).toISOString())
    .first<{ c: number }>();
  const lastVisitor = await env.DB.prepare(
    `SELECT text, created_at, telegram_message_id IS NOT NULL AS delivered FROM chat_messages
     WHERE site_id = ? AND role = 'visitor' ORDER BY created_at DESC, id DESC LIMIT 1`,
  )
    .bind(ctx.site.id)
    .first<{ text: string; created_at: string; delivered: number }>();
  const notes: string[] = [];
  if (ctx.site.owner_chat_id === null) notes.push('owner has not pressed Start on Telegram yet — notifications park in the outbox and deliver within ~5 min after /start');
  if ((outbox?.total ?? 0) > 0) notes.push(`${outbox!.total} notification(s) pending retry; parked = permanently failed after 24h (dashboard shows them)`);
  return jsonRecord({
    ok: true,
    owner_bound: ctx.site.owner_chat_id !== null,
    telegram_linked: ctx.site.owner_telegram_user_id !== null,
    bot_mode: ctx.site.is_shared ? 'shared' : 'own_bot',
    outbox: { pending: (outbox?.total ?? 0) - (outbox?.parked ?? 0), parked: outbox?.parked ?? 0 },
    visitor_messages_24h: last24?.c ?? 0,
    last_visitor_message: lastVisitor
      ? { text: lastVisitor.text.slice(0, 80), at: lastVisitor.created_at, delivered_to_telegram: !!lastVisitor.delivered }
      : null,
    notes,
  });
}

// ---- the manifest (what an agent reads first; no auth) ----

export function agentManifest(env: Env): Record<string, unknown> {
  const host = env.WORKER_HOST || HOST_FALLBACK;
  return {
    product: 'Standby — a chat widget that delivers website visitor messages to the owner’s Telegram, with anchored replies back to the site. Photos supported both ways.',
    agent_instructions: [
      'You are installing the Standby chat widget on a customer website. Follow install_steps in order.',
      'Authenticate every /api/agent/v1 call with `Authorization: Bearer <api key>` (the key looks like sbk_… and the human supplies it). NEVER print, log or echo the key.',
      'After injecting the snippet, call verify-install and iterate until ok=true, then send one test-message and report the result.',
      'If you support MCP, you may instead connect to the /mcp endpoint and use the standby_* tools — they wrap the same operations.',
      'The key is scoped to exactly ONE account/site. Never send it anywhere except ' + host + '.',
    ],
    base_url: host,
    auth: { type: 'bearer', key_format: 'sbk_<64 hex>', generate: `${host}/install/ (web) or Mini App Team tab → 🤖 Install with AI` },
    rest: [
      { method: 'GET', path: '/api/agent/manifest', auth: false, returns: 'this document' },
      { method: 'GET', path: '/api/agent/v1/site', auth: true, returns: 'site_key, config, snippet, health' },
      { method: 'GET', path: '/api/agent/v1/site/snippet', auth: true, returns: 'the exact embed HTML + install_steps' },
      { method: 'PATCH', path: '/api/agent/v1/site/config', auth: true, body: { greeting: 'string ≤200', accent_color: '#RRGGBB', position: 'bottom-left|bottom-right', offline_hours: 'null | HH:MM-HH:MM (UTC)', is_active: 'boolean' }, returns: 'updated config + fresh snippet' },
      { method: 'POST', path: '/api/agent/v1/site/test-message', auth: true, body: { text: 'string 1-500 (required)', name: 'string ≤60', page_url: 'string' }, returns: '{delivered, message_id, note}' },
      { method: 'POST', path: '/api/agent/v1/site/verify-install', auth: true, body: { url: 'public http(s) URL of the customer page' }, returns: '{ok, checks:{loader_tag_present, config_present, site_key_present}, advice[]}' },
      { method: 'GET', path: '/api/agent/v1/site/health', auth: true, returns: 'owner_bound, outbox, last message, notes' },
    ],
    mcp: {
      url: `${host}/mcp`,
      transport: 'streamable-http (stateless JSON-RPC 2.0 over POST)',
      auth_header: 'Authorization: Bearer sbk_…',
      tools: [
        'standby_get_manifest', 'standby_get_site', 'standby_get_snippet', 'standby_configure_widget',
        'standby_send_test_message', 'standby_check_install', 'standby_health',
      ],
    },
    embed_snippet_template: `<script>window.STANDBY={siteKey:"<site_key>",baseUrl:"${host}",color:"#1B7CF7",position:"bottom-right"};</script>\n<script src="${host}/widget.js" defer></script>`,
    rate_limits: { test_message: '5/hour', verify_install: '10/hour', config: '30/minute' },
  };
}

// ---- dispatcher ----

export async function handleAgentApi(request: Request, env: Env, path: string): Promise<Response> {
  try {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (path === '/api/agent/manifest' && request.method === 'GET') return jsonCors({ ok: true, manifest: agentManifest(env) });
    if (!path.startsWith('/api/agent/v1/')) return jsonCors({ ok: false, error: { code: 'not_found', message: 'unknown agent path — start from /api/agent/manifest' } }, 404);

    const ctx = await requireAgentCtx(request, env);
    const sub = path.slice('/api/agent/v1/'.length);
    const method = request.method;

    if (sub === 'site' && method === 'GET') return jsonCors(await agentGetSite(env, ctx));
    if (sub === 'site/snippet' && method === 'GET') return jsonCors(await agentGetSnippet(env, ctx));
    if (sub === 'site/config' && (method === 'PATCH' || method === 'GET')) {
      if (method === 'GET') return jsonCors({ ok: true, config: configRecord(ctx.cfg) });
      return jsonCors(await agentPatchConfig(env, ctx, (await request.json().catch(() => null)) as Record<string, unknown> | null));
    }
    if (sub === 'site/config' && method === 'PUT') {
      // agents often send PUT for updates — accept it as an alias of PATCH
      return jsonCors(await agentPatchConfig(env, ctx, (await request.json().catch(() => null)) as Record<string, unknown> | null));
    }
    if (sub === 'site/test-message' && method === 'POST') {
      return jsonCors(await agentTestMessage(env, ctx, (await request.json().catch(() => null)) as Record<string, unknown> | null));
    }
    if (sub === 'site/verify-install' && method === 'POST') {
      const b = (await request.json().catch(() => null)) as { url?: string } | null;
      return jsonCors(await agentCheckInstall(env, ctx, b?.url));
    }
    if (sub === 'site/health' && method === 'GET') return jsonCors(await agentHealth(env, ctx));
    return jsonCors({ ok: false, error: { code: 'not_found', message: `unknown agent endpoint ${method} /api/agent/v1/${sub}` } }, 404);
  } catch (e) {
    if (e instanceof ApiError) return jsonCors({ ok: false, error: { code: e.code, message: e.message }, ...(e.retryAfterMs ? { retryAfterMs: e.retryAfterMs } : {}) }, e.status);
    console.log(JSON.stringify({ route: 'agent_error', ms: 0, status: 500, detail: String(e) }));
    return jsonCors({ ok: false, error: { code: 'internal', message: 'Internal error' } }, 500);
  }
}

function configRecord(cfg: SiteConfigRow): Record<string, unknown> {
  return { greeting: cfg.greeting, accent_color: cfg.accent_color, position: cfg.position, offline_hours: cfg.offline_hours, is_active: !!cfg.is_active };
}

function jsonRecord(data: Record<string, unknown>): Record<string, unknown> {
  return data;
}

function isPublicHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return false;
  if (h === '::1' || h === '[::1]' || h === '0.0.0.0') return false;
  if (/^127\./.test(h)) return false;
  if (/^10\./.test(h)) return false;
  if (/^192\.168\./.test(h)) return false;
  if (/^169\.254\./.test(h)) return false; // link-local incl. cloud metadata
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return false;
  if (/^f[cd][0-9a-f]{2}:/.test(h)) return false; // fc00::/7 + fd00::/7 (IPv6 ULA)
  return true;
}
