// Standby — MCP server on the Worker itself (Pass 18): /mcp, streamable-HTTP
// transport, STATELESS JSON-RPC 2.0 (no session ids — every POST is complete;
// notifications answer 202). Any MCP client (Claude Code, Cursor, …) can
// connect with `Authorization: Bearer sbk_…` and drive the install:
// initialize → tools/list → tools/call(standby_*). The tools wrap the same
// handlers as the agent REST API (handlers/agentApi.ts) — one implementation,
// two transports. No SDK dependency: the protocol surface here is tiny.

import type { Env } from '../lib/types';
import { ApiError } from '../lib/types';
import { requireAgentCtx, agentGetSite, agentGetSnippet, agentPatchConfig, agentTestMessage, agentCheckInstall, agentHealth, agentManifest, CORS_HEADERS, type AgentCtx } from './agentApi';

const PROTOCOL_VERSION = '2025-06-18';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const TOOLS: ToolDef[] = [
  {
    name: 'standby_get_manifest',
    description: 'The full Standby agent spec: endpoints, auth, embed snippet template, install steps. Read this first when installing the widget.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'standby_get_site',
    description: 'The Standby site bound to this API key: site_key, current widget config, the exact embed snippet, and delivery health.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'standby_get_snippet',
    description: 'The exact <script> snippet to inject on the customer site (end of <body>, once per page) plus install steps.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'standby_configure_widget',
    description: 'Update widget settings: greeting, accent_color (#RRGGBB), position, offline_hours, is_active. Invalid values are rejected (not silently ignored).',
    inputSchema: {
      type: 'object',
      properties: {
        greeting: { type: 'string', description: 'first message the widget shows visitors, ≤200 chars' },
        accent_color: { type: 'string', description: '#RRGGBB' },
        position: { type: 'string', enum: ['bottom-left', 'bottom-right'] },
        offline_hours: { type: ['string', 'null'], description: '"HH:MM-HH:MM" (UTC) or null' },
        is_active: { type: 'boolean' },
      },
    },
  },
  {
    name: 'standby_send_test_message',
    description: 'Send a REAL visitor message through the full flow — the owner gets it on Telegram. The proof the install works.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '1-500 chars' },
        name: { type: 'string', description: 'display name, ≤60 chars (default: AI Agent Check)' },
        page_url: { type: 'string' },
      },
      required: ['text'],
    },
  },
  {
    name: 'standby_check_install',
    description: 'Fetch a public customer page and check the widget install: loader tag, window.STANDBY config, site_key. Returns checks + advice; iterate until ok=true.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'public http(s) URL of the installed page' } }, required: ['url'] },
  },
  {
    name: 'standby_health',
    description: 'Delivery health: owner bound on Telegram? outbox pending/parked? last visitor message delivered?',
    inputSchema: { type: 'object', properties: {} },
  },
];

export async function handleMcp(request: Request, env: Env): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  // Streamable-HTTP GET is for server-initiated SSE streams — we are
  // stateless and never originate streams, so GET is a plain 405.
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ ok: false, error: { code: 'bad_request', message: 'POST JSON-RPC 2.0 to /mcp (streamable-http, stateless)' } }), {
      status: 405,
      headers: { ...CORS_HEADERS, allow: 'POST, OPTIONS', 'content-type': 'application/json' },
    });
  }

  const rpc = (await request.json().catch(() => null)) as JsonRpcRequest | JsonRpcRequest[] | null;
  if (!rpc) {
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error: body must be JSON-RPC 2.0' } }, {
      status: 400,
      headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
    });
  }
  const batch = Array.isArray(rpc);
  const items = batch ? rpc : [rpc!];

  // Resolve the key ONCE per HTTP request; every JSON-RPC item shares it.
  let ctx: AgentCtx | null = null;
  let authError: string | null = null;
  try {
    ctx = await requireAgentCtx(request, env);
  } catch (e) {
    authError = e instanceof ApiError ? e.message : 'unauthorized';
  }

  const responses: Record<string, unknown>[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object' || typeof item.method !== 'string') {
      responses.push(rpcError(null, -32600, 'invalid request').body);
      continue;
    }
    const id = 'id' in item && item.id !== undefined ? item.id : null;
    const isNotification = !('id' in item) || item.id === undefined;
    try {
      switch (item.method) {
        case 'initialize': {
          const p = (item.params ?? {}) as { protocolVersion?: string };
          // Echo the client's version when we support it, else our latest.
          const version = p.protocolVersion === '2025-03-26' ? p.protocolVersion : PROTOCOL_VERSION;
          responses.push(
            okResult(id, {
              protocolVersion: version,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: 'standby', title: 'Standby widget installer', version: '1.0.0' },
              instructions: 'Install the Standby chat widget on the customer site: standby_get_manifest → standby_get_snippet → inject the snippet → standby_check_install until ok=true → standby_send_test_message. The Authorization header carries the sbk_ API key.',
            }).body,
          );
          break;
        }
        case 'notifications/initialized':
          break; // notification: no response entry
        case 'ping':
          responses.push(okResult(id, {}).body);
          break;
        case 'tools/list': {
          requireCtx(ctx, authError);
          responses.push(okResult(id, { tools: TOOLS }).body);
          break;
        }
        case 'tools/call': {
          requireCtx(ctx, authError);
          const p = (item.params ?? {}) as { name?: unknown; arguments?: Record<string, unknown> };
          const out = await callTool(env, ctx!, String(p.name ?? ''), p.arguments ?? {}, id);
          responses.push(out.body);
          break;
        }
        default:
          if (!isNotification) responses.push(rpcError(id, -32601, `method not found: ${item.method}`).body);
      }
    } catch (e) {
      if (isNotification) continue;
      if (e instanceof ApiError && e.status === 401) responses.push(rpcError(id, -32001, e.message).body);
      else if (e instanceof ApiError) responses.push(rpcError(id, -32000, `${e.code}: ${e.message}`).body);
      else responses.push(rpcError(id, -32000, 'internal error').body);
    }
  }

  if (!responses.length) return new Response(null, { status: 202, headers: CORS_HEADERS });
  return Response.json(batch ? responses : responses[0], { status: 200, headers: { ...CORS_HEADERS, 'content-type': 'application/json' } });
}

function requireCtx(ctx: AgentCtx | null, authError: string | null): void {
  if (!ctx) throw new ApiError(401, 'unauthorized', authError ?? 'Authorization: Bearer sbk_… API key required');
}

async function callTool(env: Env, ctx: AgentCtx, name: string, args: Record<string, unknown>, id: unknown): Promise<{ body: Record<string, unknown> }> {
  let payload: Record<string, unknown>;
  try {
    switch (name) {
      case 'standby_get_manifest':
        payload = { manifest: agentManifest(env) };
        break;
      case 'standby_get_site':
        payload = await agentGetSite(env, ctx);
        break;
      case 'standby_get_snippet':
        payload = await agentGetSnippet(env, ctx);
        break;
      case 'standby_configure_widget':
        payload = await agentPatchConfig(env, ctx, args);
        break;
      case 'standby_send_test_message':
        payload = await agentTestMessage(env, ctx, args);
        break;
      case 'standby_check_install':
        payload = await agentCheckInstall(env, ctx, args.url);
        break;
      case 'standby_health':
        payload = await agentHealth(env, ctx);
        break;
      default:
        return errResult(id, { content: [{ type: 'text', text: `unknown tool: ${name} — tools/list has the catalog` }], isError: true });
    }
    return okResult(id, { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false });
  } catch (e) {
    // Tool-level failures are RESULTS with isError:true (protocol errors are
    // JSON-RPC errors — those are thrown above and handled by the caller).
    const msg = e instanceof ApiError ? `${e.code}: ${e.message}` : 'internal error';
    return errResult(id, { content: [{ type: 'text', text: msg }], isError: true });
  }
}

function okResult(id: unknown, result: Record<string, unknown>): { body: Record<string, unknown> } {
  return { body: { jsonrpc: '2.0', id, result } };
}

function errResult(id: unknown, result: Record<string, unknown>): { body: Record<string, unknown> } {
  return { body: { jsonrpc: '2.0', id, result } };
}

function rpcError(id: unknown, code: number, message: string): { body: Record<string, unknown> } {
  return { body: { jsonrpc: '2.0', id, error: { code, message } } };
}
