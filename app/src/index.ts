// Standby — the Worker entrypoint: routing by pathname, four groups.
//   /api/*       visitor API + webhook + ws + health
//   /admin/*     owner dashboard API (SPA assets under /admin served via ASSETS)
//   everything else → ASSETS (widget.js, iframe app, dashboard SPA, 404-page)

import type { Env } from './lib/types';
import { errToResponse, jsonErr } from './lib/types';
import { handleTelegramWebhook, handleSharedWebhook } from './handlers/telegramWebhook';
import { handlePaymentsWebhook } from './handlers/paymentsWebhook';
import { handleBootstrap, handleChatPost, handlePoll, handleMediaUpload, handleMediaGet, handleChatRate } from './handlers/chatApi';
import { handleAccountsApi } from './handlers/accountsApi';
import { handlePremiumCheckout } from './handlers/premiumApi';
import { handleBkashClaim, handleBkashStatus } from './handlers/bkash';
import { handleAgentApi } from './handlers/agentApi';
import { handleMcp } from './handlers/mcp';
import { handleWsUpgrade } from './handlers/wsUpgrade';
import { handleAdmin } from './handlers/adminApi';
import { handleHealth } from './handlers/health';
import { runScheduledTick } from './handlers/scheduled';
import { SessionRoom } from './do/sessionRoom';
import { IpGuard } from './do/ipGuard';

export { SessionRoom, IpGuard };

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const started = Date.now();
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // Group D — webhooks (before generic /api matching)
      const hookMatch = /^\/api\/telegram-webhook\/([A-Za-z0-9_-]{1,64})$/.exec(path);
      if (hookMatch && request.method === 'POST') {
        const res = await handleTelegramWebhook(request, env, hookMatch[1]!);
        logLine(path, null, started, res.status);
        return res;
      }
      if (path === '/api/telegram-shared-webhook' && request.method === 'POST') {
        const res = await handleSharedWebhook(request, env);
        logLine(path, null, started, res.status);
        return res;
      }
      if (path === '/api/payments/webhook' && request.method === 'POST') {
        const res = await handlePaymentsWebhook(request, env);
        logLine(path, null, started, res.status);
        return res;
      }

      // Group B — visitor API
      if (path === '/api/health' && request.method === 'GET') {
        const res = await handleHealth(env);
        logLine(path, null, started, res.status);
        return res;
      }
      if (path === '/api/chat/bootstrap' && request.method === 'GET') {
        const res = await handleBootstrap(request, env);
        logLine(path, null, started, res.status);
        return res;
      }
      if (path === '/api/chat' && request.method === 'POST') {
        const res = await handleChatPost(request, env);
        logLine(path, null, started, res.status);
        return res;
      }
      if (path === '/api/chat/media' && request.method === 'POST') {
        const res = await handleMediaUpload(request, env);
        logLine(path, null, started, res.status);
        return res;
      }
      const mediaMatch = /^\/api\/media\/([0-9a-f]{32})$/.exec(path);
      if (mediaMatch && request.method === 'GET') {
        const res = await handleMediaGet(request, env, mediaMatch[1]!);
        logLine('/api/media/:id', null, started, res.status);
        return res;
      }
      if (path === '/api/chat/poll' && request.method === 'GET') {
        const res = await handlePoll(request, env);
        logLine(path, null, started, res.status);
        return res;
      }
      if (path === '/api/chat/rate' && request.method === 'POST') {
        const res = await handleChatRate(request, env);
        logLine(path, null, started, res.status);
        return res;
      }

      // Group B3 — AI-agent install API (Pass 18): manifest, REST v1, MCP.
      // CORS-enabled: browser-resident agents call these cross-origin.
      if (path === '/mcp' || path.startsWith('/api/agent/')) {
        const res = path === '/mcp'
          ? await handleMcp(request, env)
          : await handleAgentApi(request, env, path);
        logLine(path, null, started, res.status);
        return res;
      }
      if (path === '/api/premium/checkout' && request.method === 'GET') {
        const res = await handlePremiumCheckout(env);
        logLine(path, null, started, res.status);
        return res;
      }
      if (path === '/api/premium/bkash-claim' && request.method === 'POST') {
        const res = await handleBkashClaim(request, env);
        logLine(path, null, started, res.status);
        return res;
      }
      if (path === '/api/premium/bkash-status' && request.method === 'GET') {
        const res = await handleBkashStatus(request, env);
        logLine(path, null, started, res.status);
        return res;
      }
      if (path === '/api/ws' && request.method === 'GET') {
        const res = await handleWsUpgrade(request, env);
        logLine(path, null, started, res.status);
        return res;
      }

      // Group B2 — hosted-service accounts: register, business logo,
      // Mini App password login + Telegram initData login, self-serve
      // password reset (code delivered through the shared bot)
      if (
        (path === '/api/register' && request.method === 'POST') ||
        (path === '/api/mini/login' && request.method === 'POST') ||
        (path === '/api/mini/initdata' && request.method === 'POST') ||
        (path === '/api/mini/apikey' && ['POST', 'GET', 'DELETE'].includes(request.method)) ||
        (path === '/api/password/reset/request' && request.method === 'POST') ||
        (path === '/api/password/reset/confirm' && request.method === 'POST') ||
        (/^\/api\/logo\//.test(path) && request.method === 'GET')
      ) {
        const res = await handleAccountsApi(request, env, path);
        logLine(path, null, started, res.status);
        return res;
      }

      // Group C — owner dashboard API
      if (path === '/admin/auth' || path.startsWith('/admin/api/')) {
        const res = await handleAdmin(request, env, path);
        logLine(path, null, started, res.status);
        return res;
      }

      // Group A — static assets (widget.js, /widget/index.html, dashboard SPA).
      // SEO (Pass 24): HTML served from the alias hosts (try./www.) carries
      // X-Robots-Tag: noindex so those copies never compete with the apex in
      // search — the canonicals point at standby.im. Widget/API/MCP responses
      // are never touched (the widget page carries its own <meta noindex>).
      if (/^(try|www)\.standby\.im$/.test(url.hostname)) {
        const res = await env.ASSETS.fetch(request);
        const ctype = res.headers.get('content-type') ?? '';
        if (ctype.includes('text/html') && !url.pathname.startsWith('/widget/') && !url.pathname.startsWith('/api/')) {
          const headers = new Headers(res.headers);
          headers.set('x-robots-tag', 'noindex');
          return new Response(res.body, { status: res.status, headers });
        }
        return res;
      }
      return env.ASSETS.fetch(request);
    } catch (e) {
      const res = errToResponse(e);
      logLine(path, null, started, res.status);
      return res;
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runScheduledTick(env));
  },
};

function logLine(route: string, siteId: string | null, started: number, status: number): void {
  console.log(JSON.stringify({ route, site_id: siteId, ms: Date.now() - started, status }));
}
