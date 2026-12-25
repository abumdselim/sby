# Standby — Worklog & Tasklist (P0–P7)

One-line-per-task build log so nothing from the prompt series gets missed or done twice. Status legend: ☐ todo · ✅ done · ⚠ done-with-notes.

## Phase status at a glance

| Phase | Scope | Status |
|---|---|---|
| P0 | Scaffold: repo, tsconfig, vitest-pool, router skeleton, migration 0001 | ✅ |
| P1 | Telegram spine: bot client, webhook, /start claim, reply router | ✅ |
| P2 | Widget: loader, iframe app, visitor API (bootstrap/send/poll) | ✅ |
| P3 | Realtime: SessionRoom + IpGuard DOs, WS push, poll fallback | ✅ |
| P4 | Dashboard: magic-link auth, wizard, sites, customizer, customers | ✅ |
| P5 | Hardening: honeypot, limits, outbox+cron, health, quotas, isolation | ✅ |
| P6 | Docs: app README, troubleshooting, root README update | ✅ |
| P7 | Deploy: D1, KV, secrets, worker, custom domain, seed, smoke, push | ✅ |

## P0 — Scaffold

- ✅ `app/` package with wrangler 4, typescript 7, vitest 4, `@cloudflare/vitest-plugin`
- ✅ `wrangler.jsonc`: one worker `standby`, D1 `DB`, KV `CACHE`, DOs `SESSION_ROOM`/`IP_GUARD`, assets binding, `run_worker_first: ["/api/*", "/admin/*"]`, cron `*/1 * * * *`, `vars.WORKER_HOST`
- ✅ `tsconfig.json` strict + `@cloudflare/workers-types`
- ✅ Migration `0001_init.sql`: sites, site_configs, visitors, sessions, chat_messages, admin_users + site-scoped anchor index
- ⚠ `not_found_handling: 404-page` needs a `public/404.html` (P6 fix listed below)
- ✅ Router: `/api/*` (visitor) + `/admin/*` (owner) + assets fallback

## P1 — Telegram spine

- ✅ `src/lib/telegram.ts` — one `callBotApi` gate, 429 retry-once, ≤3500 send ceiling, webhook register/drop helpers
- ✅ `src/lib/crypto.ts` — AES-GCM envelope for bot tokens (HKDF from MASTER_SECRET), HMAC cookie signing, constant-time compares, per-site IP HMAC hash
- ✅ Webhook `POST /api/telegram-webhook/:siteKey` — secret-token verify (constant-time), D1 seen-set dedupe (T4), ALWAYS 200 to Telegram
- ✅ `/start` claim: only `/start <token>` binds `owner_chat_id`; bare `/start` captures identity in `admin_users` only (anti-hijack preserved)
- ✅ Reply router (R1): `reply_to_message.message_id → chat_messages.telegram_message_id`, SITE-SCOPED lookup, non-replies never broadcast, unknown anchor → explainer, never a guess

## P2 — Widget

- ✅ `public/widget.js` loader (~2 KB, iframe, launcher button, mobile full-screen media query)
- ✅ `public/widget/index.html` + `app.js` — bootstrap → optimistic send → WS; hidden honeypot field; failed-send tap-to-retry reuses the same `client_message_id`
- ✅ Visitor API: `GET /api/chat/bootstrap`, `POST /api/chat` (idempotent by client_message_id; session from signed cookie, body fallback only at session birth), `GET /api/chat/poll` (adaptive 5s→40s, paused when hidden)
- ✅ Offline hours, greeting, accent, position from `site_configs`

## P3 — Realtime (Durable Objects)

- ✅ `SessionRoom` — hibernation API, `ctx.acceptWebSocket`, autoresponse ping/pong, 50-event replay, seq-capped catch-up, DO-SQLite sliding-window rate counters
- ✅ `IpGuard` — per-site-per-IP sliding window (30/min)
- ✅ `GET /api/ws` upgrade validates session+site then forwards to the DO
- ✅ Poll fallback after 2 WS failures (per page load)

## P4 — Dashboard

- ✅ Magic-link login: handle → numeric id via `admin_users` (captured at bot /start), IpGuard 3/10min, link TTL 15 min, one-time use
- ✅ `/admin/auth` consume sets HMAC cookie (7 days), redirects to SPA
- ✅ Wizard: token paste → setWebhook+start_token → poll claim status → config → snippet
- ✅ Sites list, pause toggle, reset-connection (rotate webhook secret), delete (cascade + deleteWebhook)
- ✅ Customers (search, paginate), CSV export (server-paged 2000), per-visitor sessions, transcript, dashboard reply (same fan-out path as Telegram replies)
- ⚠ `requireOwnedSite` returns 404 for other owners' resources — isolation tested (T6)

## P5 — Hardening

- ✅ Honeypot before any write; zero-width strip; 3,500 server cap / 2,000 client cap
- ✅ Limits in DOs only (KV never a counter): 10/min + 100/h + 1000/d per session, 30/min per IP, 3/30s new-session cooldown
- ✅ Owner quotas (max_sites=3, messages/day) — hard for sites, soft for messages
- ✅ Outbox: commit-then-side-effect; unclaimed-site messages queue and drain after claim (5-min cadence, 24h park); Telegram failures retry with exponential backoff ≤12 attempts
- ✅ Cron `*/1 * * * *`: drain + stats rollup + 7-day dedupe prune
- ✅ `/api/health` `{ok, db, ts}` — external uptime target
- ✅ Secrets: `MASTER_SECRET`, `IP_PEPPER` (both random 32B), tokens AES-GCM at rest, redacted previews only

## P6 — Docs

- ✅ `app/README.md` — setup, deploy, ops
- ✅ `app/docs/troubleshooting.md` — owners + operators
- ✅ Root `README.md` points at `app/`
- ✅ `public/404.html` (assets not_found_handling target)

## P7 — Deploy (live: try.standby.im)

- ✅ D1 `standby-db` created; migrations 0001–0004 applied remote
- ✅ KV `standby-cache` created
- ✅ Secrets put: `MASTER_SECRET`, `IP_PEPPER`, `AUTH_BOT_TOKEN`
- ✅ `wrangler deploy`; custom domain `try.standby.im` attached
- ✅ Live site seeded (site_key + sealed bot token); webhook registered with secret, `drop_pending_updates`
- ✅ Smoke: health/landing/widget.js/dashboard/bootstrap/webhook-403 all green
- ✅ Pushed to GitHub as abumdselim

## Launch-gate tests (vitest, in-Workers runtime)

- ✅ T1 reply routes to the exact visitor (R1) · T2 non-reply never broadcasts · T2b non-owner ignored
- ✅ T3 outbox: Telegram failure keeps message, queues retry · T4 webhook dedupe once
- ✅ T5 rate limits → 429 + retryAfterMs · T6 two-tenant isolation → 404 everywhere
- ✅ hijack: bare /start binds nothing · claim: valid token binds owner · idempotent sends · honeypot silent-drop · AES round-trip · token redaction · login lockout · auth 401s

**Result: 22/22 green, typecheck clean.**

## Pass 2 — shared bot + dark mode (2026-12-25)

- ✅ Migration `0005_shared_bot.sql`: `sites.is_shared`, anchor lookup index
- ✅ `POST /api/telegram-shared-webhook`: one deployment bot (@standbyimbot) serves every owner; **chat id IS the tenant key** — replies route within `owner_chat_id = chat.id` scope only, so cross-tenant reads are impossible by construction
- ✅ Shared `/start`: `/start <site_key>` claims (site keys are 26-char unguessable → possession = authorization); bare `/start` = welcome only; a second chat can never steal a claimed site
- ✅ Send path: shared sites notify through `AUTH_BOT_TOKEN` (in request path AND outbox drain); bring-your-own-bot path unchanged
- ✅ Wizard: **no token needed** — empty token = shared site; verify-webhook returns the shared deep link instead of registering a per-site webhook
- ✅ `requireOwnedSite` fixed: ownership from `sites.owner_telegram_user_id` (set at creation), not an admin_users JOIN — wizard steps work before the Telegram claim
- ✅ Dark mode everywhere: landing (deep navy `#0B111C`), dashboard SPA, widget chat window, 404; brand assets from the uploaded logo pack (`public/brand/`: icon, favicon, wordmark-white, og-image)
- ✅ Launcher button now shows the Standby logo mark + `aria-expanded`
- ✅ 9 new tests (S1–S7 + secret + spoof) — **31/31 green**, typecheck clean
- ✅ Deployed: migration applied, `SHARED_WEBHOOK_SECRET` set, shared webhook registered on @standbyimbot, demo site switched to `is_shared = 1`
- ✅ Live smoke: 7/7 green + live round-trip on shared mode

## Deferred (not promised by any prompt)

- Load test (P5's "public capacity number") — needs sustained traffic; deferred deliberately
- Dashboard pending-outbox visibility — rows are inspectable via D1 today
