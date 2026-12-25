# Standby — AI Prompt Series (P0–P7)

Production-grade, copy-paste prompts for building Standby with an AI coding assistant — from an empty folder to a coordinated public launch. Companion to the **Standby Build Guide & Work Plan**.

Every prompt is self-contained: paste it as-is, in order, one per phase. Each prompt locks in specific **engineering decisions** (stated up front, with rationale) and ends with a numbered **Done-when** gate — a phase that hasn't passed its gate isn't done.

---

## Architecture in 90 seconds (read once before P0)

Standby is one Cloudflare Worker, four storage bindings, and one external dependency. The stack is chosen so that **the free tier is the prod tier for a small site** — every limit below is a free-plan ceiling, verified against Cloudflare's docs (December 2026):

| Layer | Binding | What it holds | Why this binding |
|---|---|---|---|
| Compute | 1 Worker (`standby`) | All routing: `/api/*`, `/admin/*`, widget assets | One deploy unit = zero version-skew between API and UI |
| Relational | D1 (`DB`) | Sites, sessions, messages, visitors, outbox, stats | The single source of truth; SQLite semantics; 5M rows-read + 100k rows-written/day free |
| Cache | KV (`CACHE`) | Site-config bootstrap cache (read-mostly) | Sub-ms reads on the widget's hot path; **never a counter** — free plan allows only 1,000 writes/day |
| Realtime | Durable Object (`SessionRoom`, SQLite-backed) | One per chat session: WebSocket push + authoritative rate-limit counters | Hibernation API keeps an open socket at ~0 duration cost (13,000 GB-s/day allowance); SQLite-backed DOs are the only free-tier-legal DOs |
| Static | Workers Static Assets | `widget.js`, iframe app, dashboard SPA | Asset requests bypass Worker CPU entirely; 20k files/version free |

**The one routing invariant (R1)** that makes reply-routing reliable: the owner's Telegram reply anchors to the exact visitor session via `reply_to_message.message_id → chat_messages.telegram_message_id`. Every prompt below either feeds that anchor or consumes it.

**Telegram discipline** (from the Bot API + FAQ): webhooks are verified with a per-site `secret_token` carried in `X-Telegram-Bot-Api-Secret-Token`; outbound sends respect **1 message/second per chat**; `drop_pending_updates: true` at every webhook registration so deploys don't replay old visitor messages.

**Free-tier budget that shapes the design** (per day, reset 00:00 UTC): Workers 100k requests (exceeding → Error 1027); D1 5M rows read / 100k rows written — **and Cloudflare bills index maintenance as extra rows written** ("Indexes will add an additional written row when writes include the indexed column"), so the real inbound path costs ~10–12 rows/message, not 3; KV 1,000 writes; DO 100k requests + 13,000 GB-s duration; incoming WebSocket messages bill at 20:1. Two ceilings bind message capacity: requests allow ~25k messages/day, rows-written allow ~8–10k — **the binding one is rows-written**, so the planning number is **~10,000 messages/day across all your sites**, and the only lawful source of a public capacity number is P5's load test (measuring rows_written per message via D1's `meta` object). That is why counters live in one DO (not per-request KV writes), why the outbox and stats flush in batches, why every index on a write-path table must justify itself — and why the widget never polls on a fixed schedule: a naive 5-second poll burns 720 requests/hour per open chat, so ~139 open-chat-hours would exhaust the entire daily request budget; the poll is activity-adaptive instead (P2).

---

## Shared contracts (all phases)

These contracts hold in every prompt; later prompts never redefine them.

- **IDs.** `site_key`: 26-char URL-safe (`A-Za-z0-9_`), generated with `crypto.randomUUID()` ×2 concatenated. D1 primary keys: `TEXT` from `lower(hex(randomblob(16)))` — unguessable, non-enumerable. `telegram_message_id`: Telegram's own message id — **unique only within one chat**, so uniqueness is enforced as `UNIQUE INDEX (site_id, telegram_message_id)`, never a column-level UNIQUE (a global UNIQUE breaks the moment a second bot or site exists).
- **Bot topology.** Two bot roles, so login never depends on a site bot being connected yet: the **auth bot** (one per deployment, secret `AUTH_BOT_TOKEN`) whose only job is DMing dashboard magic links, and each owner's **site bot(s)** (per-site tokens in D1) that carry customer chats. Self-host single-owner mode may point both roles at one bot; hosted mode never mixes them. Owner-binding to a site bot uses a **one-time start token**: the wizard generates `start_token` (26-char, 15-min TTL) and the owner opens `t.me/<bot>?start=<token>`; only `/start <token>` with a live token claims ownership — a bare `/start` binds nothing (P1).
- **API envelope.** Success: `{ ok: true, ...fields }`. Failure: `{ ok: false, error: { code: string, message: string } }` with a matching 4xx status. Codes are stable strings (`rate_limited`, `invalid_site_key`, `not_found`, `forbidden`) — the widget branches on `error.code`, never on message text.
- **Env contract.** Bindings: `DB` (D1), `CACHE` (KV), `SESSION_ROOM` (Durable Object namespace), `ASSETS` (Static Assets). Secrets via `wrangler secret put`: `MASTER_SECRET` (token encryption + cookie HMAC), `IP_PEPPER` (per-site salt for IP hashing), `AUTH_BOT_TOKEN` (the deployment auth bot — dashboard magic-link DMs only). Plain vars in `wrangler.toml`: none secret, ever.
- **Error/status model for messages.** `chat_messages.delivery_status` ∈ `('sent','delivered','read')` (SQLite `CHECK`): `sent` = Telegram accepted the notification; `delivered` = owner notification confirmed in the owner's Telegram (webhook ack); `read` = owner began a reply to that session. The widget renders single ✓ (sent), double ✓ muted (delivered), double ✓ brand-blue (read) — inline, 10px, under the bubble.
- **Time.** All timestamps UTC ISO-8601; rendering localizes in the client. Telegram epoch seconds are converted at the edge.
- **TypeScript strict** everywhere; `any` requires a justification comment. Prettier defaults, no semicolons debates — follow the repo's existing files.
- **File-tree convention.** `src/index.ts` (router), `src/handlers/*` (one file per route group), `src/lib/*` (pure, tested), `src/do/*` (Durable Object classes), `migrations/*.sql` (numbered), `public/*` (widget + dashboard static), `tests/*` (vitest).

---

## How to use this series

1. Run the prompts **in order** (P0 → P7) — each assumes the previous phase's code exists and its gate has passed.
2. **Model requirement:** any frontier coding model (Claude Opus/4-class, GPT-5-class, Gemini 3-class, or newer), used in an agentic CLI (Claude Code, Codex CLI, or IDE agent) so it can run tests between edits. Weaker models are fine for P6 (writing), risky for P1/P3 (concurrency).
3. **Secrets:** bot tokens appear in prompts only as `${BOT_TOKEN}` placeholders. A real token ever touches only `wrangler secret put` or the dashboard wizard's token box — never a chat message, never a log line.
4. After each prompt: pass its **Done-when** gate before moving on. A phase that isn't tested isn't done.
5. When output has bugs, reply with the exact error + file + expected behavior. Do not re-paste the whole prompt.

---

# P0 — Project Scaffold, Schema & Wrangler Config

**When to run:** Day 1 — before any code exists
**Engineering decision this phase locks in:** the whole resource topology (bindings, schema, routing skeleton) so every later prompt lands in a repo that already runs.

**Why this prompt exists:** Turns an empty folder into a valid Workers project with every binding the stack needs — and a schema whose referential integrity the D1 enforces from day one (foreign keys, non-enumerable IDs), so no later prompt has to retrofit constraints under live data.

## P0 Prompt (paste verbatim)

```
You are a senior Cloudflare Workers engineer. Scaffold a production project called "standby" with the following exact requirements:

CONTEXT
- Product: Standby — a website chat widget whose messages forward to the site owner's Telegram; owner replies route back to the visitor's widget (anchor: reply_to_message.message_id → chat_messages.telegram_message_id).
- Runtime: Cloudflare Workers free tier, TypeScript strict, one Worker with route groups /api/*, /admin/*, plus Static Assets for the widget and dashboard.
- Storage: D1 (DB), KV (CACHE), one SQLite-backed Durable Object class (SessionRoom), Workers Static Assets.
- Compatibility: use the latest stable compatibility_date (e.g. 2026-12-01); prefer wrangler.jsonc.

DELIVERABLES
1. wrangler.jsonc with: name "standby", main, compatibility_date, [assets] block (directory ./public, binding ASSETS, not_found_handling "404-page", and run_worker_first ["/api/*", "/admin/*"] — because by default matched assets are served WITHOUT invoking the Worker, so API routes must be listed explicitly), d1_databases binding DB (database_name standby-db, migrations_dir migrations), kv_namespaces binding CACHE, durable_objects binding SESSION_ROOM → class SessionRoom, [[migrations]] tag "v1" new_sqlite_classes ["SessionRoom"], and a commented-out [triggers] crons block (added in P5).
2. package.json devDependencies: wrangler, typescript, vitest, @cloudflare/workers-types, @cloudflare/vitest-pool-workers.
3. tsconfig.json: strict, module NodeNext-ish for Workers (ES2022 target, "types": ["@cloudflare/workers-types"]), noUncheckedIndexedAccess.
4. src/index.ts — a fetch() handler routing by pathname to placeholder handlers under src/handlers/, each returning 501 with a TODO comment referencing the phase that fills it (P1, P2, P3, P4).
5. migrations/0001_init.sql — full schema, SQLite dialect, with FOREIGN KEYS and non-enumerable ids (SIX tables — list them all; admin_users is created here because P1's owner-claim writes it):
   - sites(id TEXT PRIMARY KEY, owner_chat_id INTEGER, owner_telegram_user_id INTEGER, site_key TEXT NOT NULL UNIQUE, domain TEXT, telegram_bot_token TEXT, webhook_secret TEXT, start_token TEXT UNIQUE, start_token_expires_at TEXT, is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) — start_token: the one-time owner-claim token (26-char, 15-min TTL) consumed by /start <token>; UNIQUE so two sites never share a live claim token.
   - site_configs(site_id TEXT PRIMARY KEY REFERENCES sites(id) ON DELETE CASCADE, greeting TEXT NOT NULL DEFAULT '', accent_color TEXT NOT NULL DEFAULT '#1B7CF7', position TEXT NOT NULL DEFAULT 'bottom-right' CHECK(position IN ('bottom-left','bottom-right')), offline_hours TEXT, is_active INTEGER NOT NULL DEFAULT 1)
   - visitors(id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE, display_name TEXT, first_seen TEXT NOT NULL, last_active TEXT NOT NULL)
   - sessions(id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE, visitor_id TEXT NOT NULL REFERENCES visitors(id) ON DELETE CASCADE, page_url TEXT, last_message_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)
   - chat_messages(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, role TEXT NOT NULL CHECK(role IN ('visitor','owner','system')), text TEXT NOT NULL, telegram_message_id INTEGER, delivery_status TEXT NOT NULL DEFAULT 'sent' CHECK(delivery_status IN ('sent','delivered','read')), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) — telegram_message_id has NO column-level UNIQUE (Telegram message ids are unique only within one chat; a global UNIQUE collides the moment a second bot or site exists). Uniqueness and the reply lookup are both SITE-SCOPED via the index below, and the lookup query always carries site_id from the webhook's own route.
   - admin_users(telegram_user_id INTEGER PRIMARY KEY, handle TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) — dashboard magic-link identities.
   - Indexes: UNIQUE INDEX chat_msg_anchor ON chat_messages(site_id, telegram_message_id) — this both enforces the scoping and IS the reply-lookup index; chat_messages(session_id, created_at), sessions(site_id, last_message_at), visitors(site_id, last_active). Every id TEXT default lower(hex(randomblob(16))).
   - Note in a comment: D1 enforces FKs (PRAGMA foreign_keys), batches are atomic via DB.batch, and migrations should wrap schema changes that temporarily violate FK order in PRAGMA defer_foreign_keys — but this migration needs no deferral.
6. src/router.test.ts — vitest-pool-workers smoke test: router returns 501 for unknown routes, 200 for GET /api/health.

CONSTRAINTS
- Free-tier friendly: no paid bindings, no Queues, no R2, no Service Bindings.
- Everything typed; no "any" without a justifying comment.
- Output full file contents, no ellipses, no "rest stays the same".

Print files in this order: wrangler.jsonc, package.json, tsconfig.json, src/index.ts, migrations/0001_init.sql, src/router.test.ts. Then a numbered "First Run" checklist of exact wrangler commands (create D1, create KV, apply migrations, dev) with where each id goes in wrangler.jsonc.
```

**Done when:**
1. `npx wrangler dev` boots; GET /api/health returns `{ok:true}`; unknown routes return 501.
2. `wrangler d1 migrations apply` creates all six tables (sites, site_configs, visitors, sessions, chat_messages, admin_users) with FKs (verify with `PRAGMA foreign_key_list(chat_messages)` — it lists the session FK).
3. `npx vitest run` is green (router smoke test).
4. `wrangler types` (or manual check) confirms all four bindings resolve.

**Next:** P1 fills /api/telegram-webhook/<site_key> and the Telegram client library.

---

# P1 — Telegram Spine — Per-Site Webhook, sendMessage, Reply Router

**When to run:** Days 4–10 — the heart of the product, before any UI
**Engineering decision this phase locks in:** one webhook URL per site (not per bot), secret-token verification per site, and D1 — not memory — as the send-rate ledger so restarts can't burst past Telegram's 1 message/second/chat limit.

**Why this prompt exists:** Implements the three Telegram primitives every message flows through: verifying Telegram's webhook per site, notifying the owner with a card designed for the phone's notification stack, and — the piece most DIY bots get wrong — mapping the owner's reply back to the exact visitor session. Testable with curl + the Telegram app alone; no widget needed yet.

## P1 Prompt (paste verbatim)

```
You are implementing the Telegram core of Standby, a Workers-based chat-to-Telegram bridge. The P0 scaffold exists (typed router, D1 binding DB, migrations applied, tables sites/site_configs/visitors/sessions/chat_messages/admin_users — six, all with FKs). Implement, in TypeScript strict:

1. src/lib/telegram.ts — typed Bot API client:
   - callBotApi<T>(method, token, payload): POST https://api.telegram.org/bot<token>/<method>, JSON in/out; retry exactly once on 429 honoring parameters.retry_after; never throw on 4xx — return { ok, result, error }.
   - sendOwnerNotification(env, site, session, message): sendMessage to sites.owner_chat_id with parse_mode "HTML", disable_web_page_preview true, and this card structure — line 1: <b>{visitor name or "Visitor"}</b> (+ time + page in small parens); line 2: message text, truncated to the first 200 chars with "…" if longer (the FULL text is preserved in D1; Telegram's own message cap is 4,096 — our send ceiling is 3,500); line 3 (muted, no bold): "↩ Reply under this notification — your reply goes straight to the visitor." Then reply_markup = ForceReply(selective: true). Return the sent message id.
   - setWebhookWithSecret(env, site): setWebhook to https://<WORKER_HOST>/api/telegram-webhook/<site.site_key> with secret_token = site.webhook_secret (32+ chars, [A-Za-z0-9_-]), allowed_updates ["message"], drop_pending_updates true (deploys must never replay old visitor messages), max_connections 40.
2. src/handlers/telegramWebhook.ts — POST /api/telegram-webhook/:siteKey:
   - Look up the site by site_key BEFORE anything else; reject with 403 if the X-Telegram-Bot-Api-Secret-Token header does not match sites.webhook_secret (constant-time compare via crypto.subtle).
   - Deduplicate FIRST, before any write: migration 0002_webhook.sql creates processed_updates(site_id TEXT, update_id INTEGER, seen_at TEXT, PRIMARY KEY(site_id, update_id)); INSERT OR IGNORE and check meta.changes — 0 means Telegram redelivered an update we already handled → 200 and stop. The seen-set lives in D1, NOT KV (KV's 1,000 writes/day free cap would throttle all sites combined to ≤1,000 replies/day).
   - /start CLAIM (the anti-hijack rule): a bare "/start" from ANYONE binds NOTHING — reply "This bot serves <site domain>. The owner must open the setup link from the dashboard." Only "/start <start_token>" where sites.start_token matches, is unused, and start_token_expires_at is in the future claims the site: in ONE batch set sites.owner_chat_id = message.chat.id, sites.owner_telegram_user_id = message.from.id, clear start_token, and upsert admin_users(telegram_user_id, handle). This is the ONLY path that ever writes owner_chat_id.
   - A reply (message.reply_to_message present), only from the bound owner (message.from.id = sites.owner_telegram_user_id): find chat_messages WHERE site_id = <this site, from the route> AND telegram_message_id = reply_to_message.message_id — SITE-SCOPED on purpose, because Telegram message ids are unique only within a chat, so another site's messages can never collide → its session → insert the owner's text as chat_messages(role='owner', delivery_status='read' — the reply itself proves the owner read the thread). Guard the whole path in one D1 batch. Replies from anyone else: ignore silently.
   - A NON-reply text from the bound owner: reply in Telegram with the rule reminder "Reply under a customer's message so Standby knows where to send it." Never broadcast. Non-owners: ignore.
   - ALWAYS return 200 to Telegram, even on handled errors (Telegram retries non-2xx aggressively); log a structured line {route, site_id, ms, status} instead.
3. src/lib/sendLedger.ts — send-rate ledger in D1 (not memory; isolates are ephemeral): a sends table (in the SAME 0002_webhook.sql: site_id TEXT, chat_id INTEGER, sent_at TEXT, INDEX (site_id, chat_id, sent_at)) with canSendNow(siteId, chatId) = no row within the last 1.1s — Telegram's limit is 1 message/second per chat; short bursts are tolerated but 429s eventually. Use it in sendOwnerNotification to skip-and-queue (P5's outbox) rather than burst. Note in a comment: exact per-chat pacing moves into the SessionRoom DO in P3, at which point migration 0006_drop_sends.sql drops this table (write-path diet: every D1 table write also bills its indexes).
4. src/handlers/sendToTelegram.ts — POST /api/chat (visitor side, wired in P2): validate site_key, upsert session, insert chat_messages(role='visitor', delivery_status='sent'), call sendOwnerNotification, persist the returned Telegram message id into chat_messages.telegram_message_id — THIS ID IS THE ROUTING ANCHOR (R1); if Telegram fails, leave the row, return ok with delivered:false, and note the row for P5's outbox.

HARD REQUIREMENTS
- All Telegram calls go through callBotApi; no direct fetch to api.telegram.org anywhere else.
- The webhook secret never appears in any log line; tokens are redacted (first 6 + last 4) in any preview.
- Every handler is a pure function of (request, env) for testability.

Output: full contents of telegram.ts, telegramWebhook.ts, sendLedger.ts, sendToTelegram.ts, migrations/0002_webhook.sql (processed_updates + sends), plus a curl script that (a) sets the webhook against wrangler dev's URL with a placeholder token, and (b) simulates webhook POSTs with fake update JSON for SIX cases — tampered-secret, bare-/start from a stranger (must bind nothing), /start <valid token> (claims), owner-reply, owner non-reply, and the SAME update replayed twice (second must 200-and-stop) — and (c) prints the expected responses. Then the six manual test cases with expected Telegram behavior.
```

**Done when:**
1. curl with a tampered secret returns 403 and inserts nothing.
2. A STRANGER's bare `/start` binds nothing; only `/start <start_token>` from the wizard's t.me/<bot>?start=<token> link claims the site (owner_chat_id + admin_users written, token cleared).
3. Simulated visitor message → owner's Telegram shows the 3-line card with ForceReply; the row's `telegram_message_id` is populated.
4. Owner replies in Telegram (real app) → a `role='owner'` row appears with the right session_id; non-replies get the reminder, no insert.
5. The same update_id replayed twice produces exactly one row and two 200s.
6. Two sends to the same chat within 1.1 s: the second is queued, not sent.
7. Every webhook response is 200 (check `wrangler tail` — no 500s).

**Next:** P2 builds the visitor-facing widget that feeds this spine.

---

# P2 — Web Widget — Loader, iframe, Chat UI

**When to run:** Days 11–18 — only after P1's gate is green
**Engineering decision this phase locks in:** the widget is a face, not a brain — all business logic stays server-side; and rate limiting lives in the DO from day one, not in KV (free-plan KV writes cap at 1,000/day).

**Why this prompt exists:** Builds the visitor's only surface: a one-line embed, a floating launcher, and a chat window over /api/chat. Optimistic UI and honest state marks (✓/✓✓) make it feel instant on a 5-second poll budget.

## P2 Prompt (paste verbatim)

```
Build the Standby web widget for Workers Static Assets. Stack: Preact + plain CSS, no CSS framework, no icon library (inline SVG only). Bundle budget: loader ≤ 2 KB, iframe app ≤ 45 KB gzipped total.

FILES
1. public/widget.js — one-line loader. Reads window.STANDBY = { siteKey, baseUrl }. Injects a floating launcher button: 44×44px minimum tap target (WCAG 2.5.5 / Apple HIG 44pt), aria-label from config.greeting or "Open chat", brand accent from bootstrap. First click lazy-mounts <iframe src="{baseUrl}/widget/index.html?site_key=...&referrer=..."> in a rounded container; "opened" state in sessionStorage. PostMessage relay between iframe and host page (the iframe never needs cross-origin cookies).
2. public/widget/index.html + app — the iframe app:
   - Header: site greeting, presence dot (green online / grey offline), minimize (✕).
   - Message list: bubbles max-width 78% of panel; timestamps 10px; auto-scroll on new message; empty state = greeting + 2 suggested-question chips (from config) that fill the composer on tap.
   - Optimistic UI: on send, the bubble renders instantly at 60% opacity with no status mark; on HTTP success → full opacity + ✓ (sent); on poll confirming delivery → ✓✓ muted; on owner activity → ✓✓ brand accent. On failure → red retry glyph + tap-to-retry (re-POST, no duplicate row server-side: the POST is idempotent by client_message_id — add client_message_id TEXT to the send API and a UNIQUE(session_id, client_message_id) to chat_messages in migration 0003_client_msg.sql).
   - Composer: maxlength 2000, Enter sends / Shift+Enter newline, send button 36px circular.
   - Offline state: bootstrap returns offline:true when outside site_configs.offline_hours → grey presence dot + system line "We're away — leave a message, we'll reply in the morning." Composer stays open (messages queue to D1 and notify on the owner's next online window via P5's outbox).
   - Polling (P2 transport; P3 upgrades to WebSocket) — ACTIVITY-ADAPTIVE, never fixed-interval: a naive 5-second poll costs 720 requests/hour per open chat, and ~139 open-chat-hours would eat the ENTIRE 100k/day budget. Rules: poll 5 s after the visitor's own send or after any new message arrives; each EMPTY response doubles the delay (5 → 10 → 20 → 40 s cap); any new messages reset the delay to 5 s; document.hidden pauses polling entirely (resume + immediate poll on visibilitychange). Response caps at 25 messages (D1 rows-read discipline).
   - localStorage: standby:<siteKey>:session_id — namespaced per site so one domain can test multiple sites.
   - Mobile: below 768px the panel opens as a full-screen sheet (safe-area insets top/bottom).
   - Motion (design tokens): panel-open 240ms cubic-bezier(.2,.7,.3,1); new-message 180ms ease-out; hover/press 120ms; all as CSS custom properties so the dashboard customizer can retune them. prefers-reduced-motion: transforms off, opacity-only 80ms.
   - Accessibility: focus trap while open, Esc closes, aria-live="polite" on the message list, launcher is a real <button>.
3. src/handlers/chatApi.ts:
   - GET /api/chat/bootstrap?site_key → { greeting, color, position, offline, session_id, history: last 25 } (session restored from a signed cookie set here — not from a client-sent session id, so sessions can't be hijacked by guessing).
   - POST /api/chat { site_key, session_id, client_message_id, name?, text, page_url } → rate-check via env.SESSION_ROOM (P3 stub interface: same DO also counts per-IP; for NOW call a tiny in-Worker sliding window keyed by ip_hash = HMAC-SHA256(env.IP_PEPPER, ip) first 16 hex — raw IP never stored — with a TODO to move counters fully into the DO in P3; KV is explicitly NOT used for counters: free-plan KV writes cap at 1,000/day).
   - GET /api/chat/poll → messages after the cursor, capped at 25.

CONSTRAINTS
- Zero third-party requests from the iframe: system font stack, no analytics, no external images.
- CSP-friendly: no inline scripts (bootstrap data as JSON in a data-* attribute).
- The iframe must look right at 320px and 480px wide.

Output full file contents, migrations/0003_client_msg.sql, then a 10-item manual QA checklist (lazy mount, focus trap, history restore, offline banner, optimistic marks, idempotent retry, backoff timing, reduced-motion, 320px layout, full-screen sheet) and exact curl commands for bootstrap/send/poll.
```

**Done when:**
1. A one-line `<script>` on a blank static page opens a working chat; first paint of the panel ≤ 120 ms local.
2. Message typed in browser → card in owner's Telegram within 3 s; optimistic ✓ appears instantly.
3. Duplicate POST (same client_message_id) creates no second row.
4. Poll is activity-adaptive: idle intervals double to the 40 s cap, any message resets to 5 s, and a hidden tab stops polling (watch the interval grow, then freeze).
5. At 320px width: full-screen sheet, composer usable, no horizontal scroll.

**Next:** P3 upgrades delivery from polling to hibernating WebSockets.

---

# P3 — Real-Time Push — SessionRoom Durable Object (Hibernation)

**When to run:** Days 28–35 — after core flows are stable
**Engineering decision this phase locks in:** D1 stays the single source of truth for message history; the DO is a push-broker and rate-limit authority whose event log syncs to D1 lazily — paying rows-written once per batch, not once per message.

**Why this prompt exists:** Replaces polling with instant push. One SQLite-backed SessionRoom per session holds the socket and 'hibernates' between events — the only free-tier-legal way to keep sockets open (duration is billed only while active; hibernation-eligible idle is free). Also becomes the authoritative rate limiter, relieving KV permanently.

## P3 Prompt (paste verbatim)

```
Add real-time delivery to Standby using a SQLite-backed Durable Object (class SessionRoom) on the Workers free tier. Use the WebSocket Hibernation API EXACTLY as documented (import { DurableObject } from "cloudflare:workers"):

ARCHITECTURE CONTRACT
- One SessionRoom per session: env.SESSION_ROOM.idFromName(session_id).
- Widget connects: GET /api/ws?session_id&site_key → the Worker validates both, then forwards the upgrade into the DO.
- Owner reply lands (P1 router) → Worker calls the DO's pushOwnerMessage(text, messageId): DO appends to its event log AND forwards to attached sockets, then hibernates.
- D1 remains authoritative for history: the DO buffers owner-reply events in its SQLite log and flushes them to D1 in one batch per flush interval (or every N=20 events) — NOT per message. A comment must state the quota math: D1 rows-written free allowance is 100k/day and every per-message DO→D1 write burns it; batching divides the cost by N.

IMPLEMENT
1. src/do/sessionRoom.ts — the DO class:
   - fetch(): on WebSocket upgrade, create the WebSocketPair, and call this.ctx.acceptWebSocket(server, [session_tag]) — the SECOND argument is the serializer tag; getWebSockets(tag) later returns only this session's sockets. NO server.accept() anywhere (that pins the DO in memory and defeats hibernation). Reply 101 with the client end.
   - Heartbeat WITHOUT waking the DO: this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong")) — the runtime answers app-level pings itself; the client sends "ping" every 30 s; hibernating sockets stay hibernated.
   - webSocketMessage(ws, message): parse "ping" (already auto-answered, but tolerate it), and any client frames (typing indicators, cursor) — keep state ONLY via server.serializeAttachment({...}) / ws.deserializeAttachment(); NEVER a Map<WebSocket,...> on this (the isolate dies on hibernate).
   - webSocketClose(ws, code, reason, wasClean): standard handler; cleanup of attachments is implicit (attachments die with the socket).
   - pushOwnerMessage(text, messageId): this.appendEvent({type:'owner_message', text, message_id}) into the DO's SQLite event log (seq INTEGER PRIMARY KEY AUTOINCREMENT — monotonically ordered), then send JSON {type:"owner_message", text, message_id, seq} to every this.ctx.getWebSockets(session_tag); if zero sockets, just store — the poll fallback still works.
   - eventsAfter(seq): return events with seq > requested, capped 50 — the catch-up endpoint for reconnects.
   - rateLimit(key, limit, windowMs): sliding window over timestamps stored in DO SQLite (NOT in-memory), returns {allowed, retryAfterMs}; used by the Worker for per-session (10/min) and per-IP (30/min) checks. Per-IP uses a separate DO class IpGuard (idFromName(site_id + ':' + ip_hash)), so one chatty IP can't be confused with session-scoped limits.
   - Hibernation quota comment (exact numbers): DO free tier = 100k requests/day + 13,000 GB-s/day duration; hibernation-eligible idle is NOT billed duration; incoming WebSocket messages bill at 20:1 (100 frames ≈ 5 billed requests); auto-responses (setWebSocketAutoResponse) add no wall-clock time. With those numbers, 100 concurrent idle sockets cost ~0 duration.
2. src/do/ipGuard.ts — the per-IP sliding-window DO (same rateLimit pattern, no other duties).
3. src/handlers/wsUpgrade.ts — validate site_key + session; on success forward the upgrade; on failure 403 with the standard error envelope.
4. Wire P1's reply router: after inserting the owner reply in D1, ALSO call the DO's pushOwnerMessage (the DO is the fan-out, D1 stays the ledger). Delete the P2 in-Worker sliding-window rate code — SessionRoom + IpGuard now own all counters (KV was never used; keep it that way). WRITE-PATH DIET (D1 bills index maintenance as extra rows written, so cut write-path tables): now that pacing is authoritative in the DO, migration 0006_drop_sends.sql drops the P1 sends table and sendLedger.ts is deleted (the DO answers canSendNow in-memory over its SQLite); and the per-message stats upsert moves OUT of the inbound batch into the P5 cron tick (aggregate in SQL from chat_messages, one upsert per site per tick — never per message).
5. Widget transport upgrade: try WebSocket first ("/api/ws"); on error or close, retry twice with backoff, then fall back to the P2 poll loop permanently for that page load. On reconnect (socket re-established), call eventsAfter(lastSeq) to catch up exactly-once (seq is monotonic). Show a subtle "reconnecting" chip (aria-live announce), 160ms fade.

REQUIREMENTS
- Free-tier math in comments (numbers above, cite them exactly).
- Test with vitest-pool-workers: open a socket via a helper worker, push a message, assert the client frame arrives; assert hibernation-safety by serializing an attachment, simulating a new isolate (re-instantiating the DO), and reading it back.
- Deploy transparency: a socket open across a deploy must reattach client-side (the client's reconnect path already covers it — assert it in the test).

Output: the full SessionRoom class, IpGuard class, wsUpgrade.ts, the reply-router diff, the widget transport diff, and the vitest file. Then a short paragraph: what changes in capacity math now that sockets are held open (requests/day unchanged; duration ≈ 0 while hibernated; D1 rows-written divided by flush batch size).
```

**Done when:**
1. Owner reply visible in an open widget in under 1 s (no poll due).
2. Idle for 5 minutes → `wrangler tail` shows no DO activity; the socket still receives a push instantly (hibernation + auto-wake work).
3. Kill the socket (dev restart): client reconnects, catches up via `eventsAfter`, shows no duplicates.
4. Rate limits now answer from the DOs: 11th message in a minute → `{ok:false, error:{code:"rate_limited"}}` with `retryAfterMs`.
5. The vitest suite (socket push, attachment hibernation, reconnect catch-up) is green.

**Next:** P4 wraps the product around the owner: wizard, customizer, customers, history.

---

# P4 — Owner Dashboard — Wizard, Customizer, Customers, History

**When to run:** Days 19–27 (can overlap P3)
**Engineering decision this phase locks in:** the owner's identity is their Telegram account (magic-link sign-in via a deployment-level **auth bot**, so login never depends on a site bot existing yet), and every site-scoped query is owner-scoped server-side — a site_id from the client is never trusted, only verified against ownership.

**Why this prompt exists:** Turns the project from a developer script into a product: the 60-second install wizard, live-preview customizer, the customer list, and the conversation history — the complete dashboard.standby.im experience. The two-bot topology (auth bot = login DMs only; site bots = customer chats) is what makes the onboarding loop work: a brand-new owner logs in with NO site bot connected yet, then connects one through the wizard.

## P4 Prompt (paste verbatim)

```
Build the Standby owner dashboard (dashboard.standby.im) as Static Assets + API routes inside the SAME Worker. Vanilla Preact, hash routing (#/wizard, #/sites, #/site/:id, #/customers, #/history/:session).

AUTH (implement first) — TWO-BOT TOPOLOGY, breaking the login↔bot deadlock:
- The AUTH BOT (deployment-level, token in secret env.AUTH_BOT_TOKEN, set via `wrangler secret put`) exists ONLY to deliver dashboard magic links. It is created once by the deployer (self-host: may be the same physical bot as your site bot; hosted: a separate, central bot, never mixed with customer traffic). Because login uses this bot, a brand-new owner with NO site bot can always sign in — the deadlock "dashboard needs a bot DM, bot setup needs the dashboard" is impossible.
- Magic-link sign-in: owner enters their Telegram handle → validate format ^@[a-zA-Z][a-zA-Z0-9_]{4,30}$ (no resolve-attempt, no messages to arbitrary handles: the auth bot can only DM people who have started it, so the UI says "Open Telegram, press Start on the auth bot @..., then enter your handle").
- POST /admin/api/login {handle} → validate the handle server-side against ^@[a-zA-Z][a-zA-Z0-9_]{4,30}$; creates login_tokens row (migration 0004_visitors.sql also creates login_tokens: token TEXT PRIMARY KEY, telegram_handle TEXT, expires_at TEXT, used_at TEXT) (token = 32-char random, expires_at = now+15min, one-time use). Per-IP brute-force protection: IpGuard DO, 3 attempts / 10 min. The AUTH BOT DMs a one-time link /admin/auth?token=... — click → Worker resolves the handle to telegram_user_id at claim time, sets a signed session cookie (HMAC-SHA256 over telegram_user_id + expiry, secret env.MASTER_SECRET, 7-day expiry, HttpOnly, Secure, SameSite=Lax) and redirects to #/sites.
- Every /admin/api route verifies the cookie via requireAdmin(env, request) and every site-scoped route additionally calls requireOwnedSite(env, session, site_id) — ownership derived from the session's telegram_user_id → sites, NEVER from a client-supplied site_id alone. Cross-owner access returns 404 (not 403 — don't reveal existence).

PAGES & FLOWS
1. #/wizard — resilient to re-entry (each step idempotent, server-state-driven):
   a. Paste bot token: client-side format check ^[0-9]+:[A-Za-z0-9_-]{30,}$; POST /admin/api/sites {bot_token} → server stores token AES-GCM-encrypted (key derived from env.MASTER_SECRET via HKDF), returns redacted preview (first 6 + last 4). NEVER localStorage, never echoed.
   b. Connect: server registers the webhook via P1's setWebhookWithSecret (per-site URL /api/telegram-webhook/<site_key>, per-site secret) with drop_pending_updates, generates the one-time start_token (26-char, 15-min TTL) on sites, and shows the deep link t.me/<bot>?start=<start_token> as a big button ("Open Telegram and press Start"). The page polls GET /admin/api/wizard/status?site= every 5 s (auto-stop after 60 s) until sites.owner_chat_id IS NOT NULL (only /start <start_token> flips it — P1's claim rule; a stranger's bare /start can never hijack). Then show t.me/<bot> link + a test-message send button.
   c. Configure: domain (optional), greeting, accent color (5 presets: #1B7CF7, #0F172A, #2E8B57, #C9A227, #7C3AED — contrast-safe, no free-form picker), position, offline hours, is_active defaulting to TRUE. On save: generate site_key (26-char from 2× crypto.randomUUID), return the embed snippet with a Copy button:
      <script>window.STANDBY={siteKey:"...",baseUrl:"https://chat.standby.im"};</script>
      <script src="https://chat.standby.im/widget.js" defer></script>
2. #/sites — cards: active toggle, 7-day message counts (D1 aggregate), webhook health chip (last successful webhook ack age).
3. #/site/:id — customizer with LIVE PREVIEW: iframe of the real widget with this site's config; edits save on blur with a 300 ms debounce; the preview iframe reloads only on confirmed save (never mid-edit).
4. #/customers — one row per visitor across their sessions: display name (or "Visitor"), first seen, last active, total messages, last page, status chip (Active / Replied / Waiting derived from chat_messages). Search: SQL LIKE over display_name; site filter; "Export CSV" → GET /admin/api/customers.csv?site_id with Content-Disposition: attachment; server pages internally at 2,000 rows per query and streams parts (no unbounded query, no client-side blob).
   Query shape: visitors LEFT JOIN sessions LEFT JOIN chat_messages aggregated per visitor (migration 0004_visitors.sql added backfills: visitors.id = sessions.visitor_id).
5. #/history/:session — full transcript both roles, visitor metadata, and a "reply from dashboard" composer that calls the SAME code path as the Telegram reply router (dashboard replies are first-class: they insert role='owner' AND fan out via the DO push).

API CONTRACT (all under /admin/api/*, standard envelope {ok,error:{code,message}})
- POST /admin/api/login, GET /admin/api/session, POST /admin/api/logout
- POST /admin/api/sites (wizard step a), POST /admin/api/sites/:id/verify-webhook (step b), PATCH /admin/api/sites/:id/config (step c + customizer)
- GET /admin/api/wizard/status?site=
- GET /admin/api/customers?site_id&q=&page= (20/page), GET /admin/api/customers/:id/sessions
- GET /admin/api/sessions?site_id&page=, GET /admin/api/sessions/:id/messages
- GET /admin/api/customers.csv?site_id

SECURITY
- Bot token: AES-GCM at rest, redacted preview only, never in GET responses or logs.
- Session cookie: signed, HttpOnly, Secure, SameSite=Lax, 7-day rotation.
- requireOwnedSite on every site-scoped route (list in output which routes call it).

Output: files list first, then full source; a numbered magic-link sequence diagram in text; migrations (0004_visitors.sql backfill included); a 12-item QA checklist covering wizard re-entry at each step, token format errors, webhook health chip, preview debounce, customers search/filter/CSV, cross-owner access → 404, cookie expiry, and login rate-limit lockout.
```

**Done when:**
1. A non-developer goes zero → embeddable snippet in under 5 minutes (no wrangler).
2. Wizard is re-entry safe: refresh mid-step loses nothing; each step resumes correctly.
3. Cross-owner probe: owner A's cookie on owner B's site/customer/CSV → 404s everywhere.
4. CSV of 2,500 customers downloads completely (paged server-side), opens in a spreadsheet with headers intact.
5. Dashboard reply appears in the open widget in < 1 s (P3 fan-out reused).

**Next:** P5 hardens for strangers: spam, secrets, failure, observability, quotas.

---

# P5 — Hardening — Abuse, Secrets, Failure, Observability, Quotas

**When to run:** Days 28–35 — the launch gate
**Engineering decision this phase locks in:** abuse control is layered cheapest-first and all counters live in DOs (KV stays read-mostly); failure is queued, never dropped; and the free-tier escape hatch is a written table, not a surprise.

**Why this prompt exists:** A public chat endpoint is an abuse magnet. This prompt adds the defenses, secret hygiene, a D1 mini-outbox with a cron drain, minimal legal observability, per-owner quotas — and doubles as a security-review checklist over everything P1–P4 built.

## P5 Prompt (paste verbatim)

```
Harden Standby (Workers + D1 + DO + widget) for public launch. Audit first, then implement, TypeScript strict:

1. ABUSE LAYER (ordered, cheapest first):
   - Honeypot: hidden field name="website" in the widget composer — any value → respond { ok: true } (HTTP 200) and store nothing (don't tip off bots).
   - Limits (all in DOs, sliding windows, SQLite-backed): per-session 10 msgs/min + 100/hour + 1,000/day (SessionRoom); per-IP 30/min across sessions of that site (IpGuard DO, idFromName(site_id + ':' + ip_hash), ip_hash = HMAC-SHA256(env.IP_PEPPER, ip) first 16 hex — HMAC, not bare SHA-256, so a leaked digest doesn't allow global linkability; raw IP never stored).
   - Message filters: strip zero-width chars, collapse 5+ line breaks, reject >2,000 chars client-side / >3,500 server-side, per-site owner-editable word list (default empty — privacy stance).
   - New-session cooldown: max 3 messages in the session's first 30 s.
2. SECRET HYGIENE:
   - Bot tokens: AES-GCM at rest, key from env.MASTER_SECRET via HKDF (P4 already laid this; audit it's true everywhere — including any copy in logs or error traces).
   - "Reset connection" button: rotates webhook_secret, re-registers the webhook (setWebhookWithSecret), invalidates any in-flight updates — one action.
   - Audit pass: list every place the code touches a secret; each gets a redaction or a fix.
3. FAILURE BEHAVIOR (D1 mini-outbox; Queues are NOT used — free-tier constraint):
   - pending_notifications table (migration 0005_outbox.sql: id, site_id, session_id, payload JSON, attempts INTEGER default 0, next_attempt_at TEXT, created_at, INDEX (next_attempt_at)).
   - Telegram down/5xx/429 at send time → enqueue with next_attempt_at = now + retry_after (or 60 s for 5xx). Never drop a visitor message.
   - Drain: [triggers] crons = ["*/1 * * * *"] — one cron expression, one trigger (free plan allows 5 cron triggers/account; we use 1). The scheduled() handler drains up to 100 pending rows per tick with exponential backoff (60s → 24h cap), re-checking canSendNow pacing. Comment the math: 1,440 invocations/day counts against the 100k/day Worker requests — negligible; each drain tick reads ≤ 100 rows (D1 rows-read) and writes ≤ 100 (rows-written), well inside 100k/day.
   - Widget on 429: inline "You're sending fast — take a breath", composer disabled retryAfterMs.
4. OBSERVABILITY (free-tier legal):
   - One structured log line per request: {route, site_id, ms, status} via console.log (wrangler tail).
   - GET /api/health: {ok, db: true/false, ts} (subcheck: SELECT 1) — for an external free uptime monitor; also warms cold starts.
   - message_stats table per site per day (site_id, day, inbound, outbound, replies) — NO per-message upsert (each costs its indexes too); the cron tick aggregates each site's day from chat_messages in ONE UPDATE ... ON CONFLICT upsert per site per tick — never KV (1,000 writes/day cap).
6. LOAD TEST (the only lawful source of a public capacity number): a script (scripts/loadtest.mjs or a wrangler dev loop) sends N=100 realistic visitor messages through POST /api/chat and reads D1's meta.rows_written per query; it prints a table: requests/message, D1 rows_written/message (expect ~10–12 AFTER the P3 diet), and derives the two ceilings — requests-ceiling and rows-written-ceiling (100k/day ÷ rows_per_message). The README's public capacity claim must quote the MEASURED number with "measured by the load test, your workload varies" — never a modeled estimate.
5. MULTI-TENANT ISOLATION (hosted posture):
   - Audit every /admin/api route calls requireOwnedSite — output the list, each verified.
   - Isolation test (vitest): two owners, two sites, two bots — A's cookie on B's site_id, customer list, CSV, history → all 404.
   - Per-owner quotas (config in a owner_quotas table: max_sites default 3, messages_per_day default 1,000): enforced in the inbound handler BEFORE any write; on breach the OWNER sees a dashboard banner "Site limit reached", the visitor still gets a normal 200 with a soft-fail note (a visitor must never see a tenant's billing state).
6. LEAVE-THE-FREE-TIER TABLE: print a table "symptom → likely ceiling → action" with EXACT numbers: Error 1027 banner at peak → Workers 100k req/day → Workers Paid $5/mo; D1 "rows written exhausted" → 100k/day → D1 paid; widget slow + KV errors → 1k writes/day → stopgap: you shouldn't be writing KV (audit); DOs failing to start → DO rows read/written 5M/100k per day → reduce flush batch or move stats. Also note KV reads cap at 100k/day, and CSV/exports count as D1 rows-read.

Output: changed/new files, the secret-audit list (every touchpoint + fix), the isolation test file, and a 10-item launch-blocking checklist where each item is DONE-able in code or an explicit decision.
```

**Done when:**
1. Honeypot + all rate limits fire in tests (11th msg/min → rate_limited; 31st per-IP → rate_limited; new-session burst → cooldown).
2. Telegram outage simulation (429/529 in tests): visitor messages enqueue, drain delivers when the API recovers, zero loss.
3. Token redaction verified: `wrangler tail` during a full wizard run shows no token or secret material.
4. Isolation test green (A-on-B → 404 across every route).
5. The leave-the-free-tier table exists with exact verified numbers.
6. The load test runs and prints rows_written/message; the measured capacity number (not 25k) is what P6's README quotes.

**Next:** P6 writes the docs and positioning; P7 plans the launch.

---

# P6 — Docs, Landing Page & Positioning Copy

**When to run:** Days 36–42 — launch week
**Engineering decision this phase locks in:** the product's public voice — plain words, free-tier honesty, and support-copy that deflects real failure modes.

**Why this prompt exists:** The README is the landing page for the developer persona; the docs are the product for the non-developer. This prompt produces both, plus hosted-version landing copy — all consistent on the two differentiators: 60-second install, your-data-your-D1.

## P6 Prompt (paste verbatim)

```
Write the launch documentation set for Standby — "a website chat widget that turns your Telegram into your inbox." Two personas: (A) solo developer/freelancer self-hosting, (B) non-technical small-business owner on the hosted version.

DELIVERABLE 1 — README.md (the landing page):
- Hero: one-sentence value prop + 3-step install (paste snippet, open the wizard's Telegram link and press Start, you're live) + a 3-node text mini-diagram (visitor → Worker → Telegram → back).
- "Why Standby" table: 4 rows (vs tawk.to-style inbox tools, vs plain Telegram button widgets, vs Intergram, vs full helpdesks) — what each forces on you vs what Standby does. Confident tone, no trash-talk, no competitor name-dropping beyond the category.
- Quickstart (self-host): prerequisites (Node 20+, free Cloudflare account, Telegram account, your own domain); an 8-step numbered guide from git clone to a test message in Telegram, with exact wrangler commands and where every value comes from (D1 id, KV id, MASTER_SECRET, IP_PEPPER, AUTH_BOT_TOKEN via `wrangler secret put`, site bot token via the dashboard wizard only).
- Configuration reference: every wrangler.jsonc key and dashboard setting, one line each.
- Free-tier honesty section with EXACT numbers: 100k requests/day (Error 1027 on breach), D1 5M rows-read + 100k rows-written/day (NOTING that Cloudflare bills index maintenance as extra rows written, so real write paths cost ~10–12 rows/message, not 3), KV 1,000 writes/day (and that Standby's design keeps KV read-mostly), DO 100k requests + 13,000 GB-s/day with hibernation making open sockets ~free, incoming WS messages 20:1. Capacity claim: quote P5's MEASURED load-test number (≈10k messages/day class, NOT a theoretical 25k), phrased "measured by our load test; your workload varies."
- FAQ: 8 real questions (Is my data mine? Telegram is banned in my country — now what? Why not WhatsApp? Does my visitor need Telegram? What happens at the limits? Can my team answer in one group? Do you store file contents? How do I uninstall cleanly?).

DELIVERABLE 2 — docs/ structure: file tree (getting-started, self-hosting, customizing, telegram-best-practices, api, troubleshooting) one line each; then write the FULL troubleshooting page — 12 items mapped from the real failure modes: webhook 403 (secret rotated?), silent no-delivery (owner never pressed Start), Error 1027 (daily cap — what resets at 00:00 UTC), 429 from Telegram (pacing), offline-hours confusion, session restore quirks, CSP blocks the iframe (host-site CSP notes), customizer preview stale, CSV export size limits (2,000-row server pages), rate-limited login (3/10min), reconnect chip visible too long, migrating off Standby (data export).

DELIVERABLE 3 — Landing copy blocks (hosted version): hero headline ≤ 9 words; subhead ≤ 20 words; 3 feature cards (≤ 12-word titles + 30-word bodies); 3-step how-it-works; 2 social-proof slots rendered as literal [REPLACE WITH REAL QUOTE — never ship fake quotes]. Voice: plain words, zero jargon, banned words: revolutionize, seamless, leverage.

Print README.md in full, then the docs tree, then the troubleshooting page in full, then the landing copy blocks.
```

**Done when:**
1. A developer can follow the README clone → first message without asking anything (all commands exact, every value's source named).
2. The troubleshooting page covers all 12 failure modes and names the exact reset/limit numbers.
3. No banned words anywhere; no fabricated quotes (REPLACE markers literal).
4. Docs tree matches the repo's actual structure.

**Next:** P7 turns everything into a coordinated launch.

---

# P7 — Launch Plan — Channels, Assets & First-Week Metrics

**When to run:** Days 38–42 — the last prompt
**Engineering decision this phase locks in:** the metrics are defined as D1-queryable events BEFORE launch, so week-one data is computable without new instrumentation.

**Why this prompt exists:** A launch is a checklist, not a vibe. This prompt produces the runbook: paste-ready assets per channel, a realistic week timeline, and honest tripwires wired to real queries.

## P7 Prompt (paste verbatim)

```
Create the launch runbook for Standby's public debut. Inputs: self-hosted open-core repo live, hosted version deferred until demand exists, one founder, zero budget, ~2 hours/day launch week.

PRODUCE
1. CHANNEL PLAN (ordered by founder-time ROI, one-paragraph rationale each):
   - Product Hunt (Tuesday 00:01 PT): exact listing fields — name, tagline ≤ 60 chars no buzzwords, maker's first comment 150–200 words honest about the free-tier architecture, 5 screenshot captions.
   - Hacker News Show HN: 3 title options ≤ 80 chars no clickbait; first comment = the technical angle (the free-tier capacity math IS the story); rule: reply to every comment in the first 3 hours.
   - Reddit: 3 subreddits with per-sub angles (r/webdev embed-snippet walkthrough, r/SideProject build-in-public numbers, r/Telegram bots-community etiquette); 200-word bodies.
   - Telegram communities: 5 group archetypes; a 120-word permission-DM template (never spam-post).
   - GitHub as a channel: topics tags, social preview description, Discussions seeded with 3 questions.
2. LAUNCH WEEK TIMELINE: Mon–Sun table (Day / Action / Time budget / Success signal), total ≤ 14 hours.
3. METRICS DASHBOARD — every metric defined as an EXISTING D1 query (no new instrumentation):
   - North star: first owner reply per site per week = SELECT DISTINCT session_id FROM chat_messages WHERE role='owner' AND created_at >= :week — grouped by site.
   - Funnel with event definitions: repo view → clone (GitHub, external) → deploy/activated (sites.owner_chat_id IS NOT NULL) → snippet installed (EXISTS chat_messages where session.site_id = X, or the first widget bootstrap) → first visitor message (MIN(chat_messages.created_at) WHERE role='visitor' per site) → first owner reply (north star). Name the exact table+column for each step.
   - Tripwires in honest format — 4 total, each naming its query: "If < 10 activated sites (sites.owner_chat_id IS NOT NULL) within 72 h of PH+HN, the install friction hypothesis is wrong — run a 5-user test before writing more code." Plus: < 40% activated→installed conversion after 7 days; zero north-star replies by day 7; support burden > 1 issue per 2 installs (GitHub issues vs activated sites).
4. FIRST-USER SUPPORT SCRIPT: a 5-message welcome DM sequence for the first 20 users (message 1 within 24 h: thank + one question "What did you install it on?"); the rule: every support conversation becomes a docs PR the same day.

Format everything as ready-to-paste assets (exact titles, exact first comments, exact DM texts). No strategy platitudes; every line executable by one tired founder.
```

**Done when:**
1. Every channel asset is paste-ready verbatim (no placeholders left except the ones the founder must fill: links, screenshots).
2. Every funnel step and tripwire names its exact D1 table/column.
3. The week timeline sums to ≤ 14 hours and names each day's success signal.
4. The support script is 5 concrete messages, not themes.

**Next:** After launch the series loops: real user feedback becomes the input for P8-style iteration prompts ("P8: file sharing", "P8: AI auto-reply"), written in the same shape — context, contracts, constraints, done-when.

---

## Appendix — What "done" means for the whole series

| Phase | The one gate that matters |
|---|---|
| P0 | Schema has enforced FKs; router 501s; vitest green |
| P1 | Only `/start <start_token>` binds a site (a stranger's bare /start never can); a real Telegram reply lands as role='owner' on the right session; replayed updates dedupe |
| P2 | A visitor's browser → owner's Telegram → browser round-trip on a static page; the poll backs off when idle |
| P3 | Sub-second push through a hibernating DO; reconnect catches up exactly-once; write-path diet applied (sends table dropped, stats cron-batched) |
| P4 | A non-developer installs in < 5 min (auth bot logs them in before any site bot exists); cross-owner access 404s |
| P5 | Abuse bounded, no dropped messages in failure tests, secrets redacted, load test publishes the MEASURED capacity number |
| P6 | README quickstart completable without human help; capacity claim quotes the load test, not a model |
| P7 | Every launch metric computable from D1 as-is |

*Prompt series v2.1 — audited against Cloudflare Workers, D1, KV, Durable Objects and Telegram Bot API documentation (December 2026), plus a third-party security/capacity review (owner-claim hijack, per-chat message-id scoping, login topology, polling and rows-written budgets — all addressed above). MIT-licensed: edit freely for your own stack.*
