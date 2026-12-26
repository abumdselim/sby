# Standby (app) — Cloudflare Worker

Website chat widget whose inbox is Telegram. One Worker, D1 (source of truth), KV (read cache), two Durable Object classes (WebSocket push + rate counters), static assets (widget + dashboard). External dependency: the Telegram Bot API only. Runs on the Cloudflare free tier at small scale.

The full engineering blueprint lives in the repo root (`../README_BLUEPRINT.md`, SDD, build guide, prompt series). This README covers **running, deploying, and operating this app**.

## Docs

| File | One line
|---|---|
| [docs/getting-started.md](docs/getting-started.md) | Non-technical owner: sign in, add a site, paste the snippet, answer in Telegram
| [docs/self-hosting.md](docs/self-hosting.md) | 8-step self-host from `git clone` to first message, with the leave-the-free-tier table
| [docs/customizing.md](docs/customizing.md) | Customizer settings and snippet options (colors, position, offline hours)
| [docs/telegram-best-practices.md](docs/telegram-best-practices.md) | Owner habits: reply-under-card, pacing, offline hours, hygiene
| [docs/api.md](docs/api.md) | HTTP API reference: visitor endpoints, webhooks, owner API, rate limits
| [docs/troubleshooting.md](docs/troubleshooting.md) | Failure modes for owners and operators
| [docs/launch-runbook.md](docs/launch-runbook.md) | Launch plan: channels, week timeline, D1-computed metrics, support script

## Layout

```
app/
  src/
    index.ts                 entrypoint: routing (/api/*, /admin/*, assets) + cron
    lib/                     types, crypto (AES-GCM envelope, HMAC), telegram client,
                             outbox math, ratelimit contracts, media helpers, apikey (agent keys),
                             sanitize, plan (the ONE plan resolver + tier limits)
    handlers/
      telegramWebhook.ts     verify → dedupe → /start claim | account auth | team join | reply router (R1)
      chatApi.ts             visitor bootstrap/send/poll + media upload/serve — photos, voice notes, PDF files, video (idempotent, cookie sessions, lead details, team fan-out, plan-tier quotas + notices)
      accountsApi.ts         hosted flow: register, business logo, Mini App password + initData login, password reset
      paymentsWebhook.ts     provider-agnostic purchase webhook (auto premium, idempotent by event id)
      premiumApi.ts          GET /api/premium/checkout — Buy button + bKash config read (Pass 11 + 21)
      bkash.ts                manual bKash verification: claim submit, status, operator ✅/❌ review via the shared bot (Pass 21)
      wsUpgrade.ts           WebSocket upgrade → SessionRoom DO
      adminApi.ts            dashboard API: magic-link/password/initData sessions (owner + member roles), wizard, sites, customers, report, team
      scheduled.ts           cron: outbox drain (owner + team copies), stats rollup, dedupe prune
      agentApi.ts            AI-agent install API: manifest, /api/agent/v1 (site/snippet/config/test-message/verify-install/health), Bearer sbk_ keys
      mcp.ts                 MCP server at /mcp — stateless streamable-HTTP JSON-RPC, 7 standby_* tools wrapping agentApi
      health.ts              GET /api/health
    do/
      sessionRoom.ts         SessionRoom DO (hibernating WS, event log, rate windows)
      ipGuard.ts             IpGuard DO (per-IP sliding window)
  migrations/                0001 schema · 0002 webhook+outbox · 0003 admin · 0004 login · 0005 shared bot · 0006 write-diet · 0007 accounts · 0008 team · 0009 member mini · 0010 self-service (password reset + premium codes) · 0011 payment events · 0012 media (photos) · 0013 api keys (AI agents) · 0014 media kinds (voice + PDF) · 0015 bKash claims · 0016 plan tiers (quota notices + quota_skipped)
  public/
    register/                hosted-flow signup (business name, logo, password)
    reset/                   self-serve password reset (code via the shared bot)
    premium/                 premium page: manual bKash card (send money → TrxID+time claim), provider Buy button if wired, graceful fallback
    demo/                    live demo — a fake client site with the widget embedded exactly as a customer installs it
    mini/                    Telegram Mini App dashboard (Telegram initData auto-login + password gate, member mode, Team tab)
    widget.js                embed loader (chat-bubble icon, spring open/close animation, one script tag)
    widget/                  iframe chat app (vanilla JS, optional lead details, photo attach + lightbox, voice recorder, PDF attach, audio/file bubbles, typing indicator, Supported-by footer)
    install/                 "Install with AI" page (prompt generator + MCP config)
    llms.txt                 agent-readable product map
    admin/                   dashboard SPA (hash routing, vanilla JS)
    index.html               landing (international SaaS, English — animated hero demo, live round-trip section, plan cards + comparison) · 404.html
  tests/                     vitest suite, in-Workers runtime (221 tests incl. the load test)
  WORKLOG.md                 phase-by-phase build log (P0–P7 + passes 2–12)
  docs/                      getting-started · self-hosting · customizing · telegram-best-practices · api · troubleshooting · launch-runbook
```

## The hosted flow (register → user ID → Mini App)

The default path for owners on this deployment:

1. **Register** at `/register/` — business name, logo (auto-resized, stored in D1), optional contact, and a password. The account + its site (shared-bot) are created at once and a **user ID** (`sb-…`) is issued.
2. **Authenticate in the bot** — send the user ID to @standbyimbot (bare message or `/start sb-…`). The binding writes `accounts.telegram_user_id/chat_id` and `sites.owner_chat_id` atomically; the bot replies with the branded welcome (logo photo + **📊 Open dashboard** button) and installs the Mini App as the chat's ☰ menu button.
3. **Mini App** (`/mini/`) — opened from Telegram it signs in automatically (`POST /api/mini/initdata` validates Telegram's WebApp HMAC — no password); in a browser the password gate applies (`POST /api/mini/login`, PBKDF2). Then chat counts, chat history + reply, daily reports, and every visitor's name/email/phone.

Rules:

- **Cross-site visitor sessions (Pass 24)**: the widget lives in an iframe on the CUSTOMER's site, where Safari/Firefox block or partition third-party cookies — so sessions ride a **signed, site-bound token** (`sessionId.exp.sig`, HMAC-SHA256, 30-day sliding expiry) returned by bootstrap and every chat send, carried on all visitor endpoints as `X-Standby-Session` and on the WebSocket as `st=`. The CHIPS cookie (`SameSite=None; Partitioned; Path=/api/`) still works where browsers allow it. A raw unsigned `session_id` only births NEW sessions (an existing session can never be resumed without the signature), and bootstrap provisions a fresh identity in the JSON so a first-time visitor can send at all. Proven in real browsers on a real outside origin (Chromium, third-party-cookies-blocked Chromium, Firefox): the conversation survives reload and navigation, photos upload, the owner reply arrives over the WebSocket, and the poll safety net delivers with the WebSocket killed.
- **Terms & refunds (Pass 24)**: `/terms/` — acceptable use, plans and limits (never the internal 2,000), manual bKash payments, the refund policy in one editable block (7-day window, same bKash number back, bKash charges deducted), retention summary, honest availability, Bangladesh governing law. Linked from the footer, `/premium/` (right above the claim submit), `/register/` and `/privacy/`.
- **SEO basics (Pass 24)**: `/sitemap.xml` (7 public pages, lastmod), `robots.txt` (disallow /admin/ /mini/ /api/ /widget/ /reset/ /mcp + the Sitemap line), absolute canonicals on every public page, OG/Twitter tags with an absolute og:image, `<meta robots noindex>` on /admin/ /mini/ /widget/ /reset/, and `X-Robots-Tag: noindex` on HTML served from the try./www. aliases (canonicals point everything at the apex).
- **Plan tiers (Pass 22 + 23)**: **Free** — 100 visitor messages/day (UTC), **text + photos** (compressed ≤1 MB, 20 photos/day guard), full dashboard, every security layer, 15-day chat/lead history (7-day photos). **Premium** — no visible limit (fair use: an internal 2,000/day cap, never printed on the landing page), full-quality photos, voice notes, PDF files and video (≤8 MB), **365-day history**, the **monthly Telegram report** (summary + leads/messages CSV + chats HTML), team answering (owner + 9), multiple businesses, workspace switching, footer removal. Owner replies never count toward the daily limit; the limit is enforced BEFORE any write; over-quota messages are stored + flagged `quota_skipped` (transcripts show *"not notified — daily limit"*) and never lost; the owner gets one 80% warning + one limit notice per site per UTC day (deduped by `quota_notices`, never KV). Visitors never see plan wording — `GET /api/chat/bootstrap` returns per-kind capability bits (`photo/voice/file/video` + the legacy `media` bit + `photoMaxBytes`), gated endpoints reject with a generic `403 feature_unavailable` BEFORE touching storage, and a cached old widget keeps behaving.
- **Data retention & reports (Pass 23)**: the cron pruner is plan-aware (15/7 days Free, 365 Premium, a 14-day downgrade grace keeps Premium windows) and **batched + bounded** (≤2,000 rows/tick, 90-key DELETE chunks, index-driven, resumed next tick) with a once-per-7-days owner warning before anything is deleted and a grace-end notice 2 days out. The monthly report (1st–2nd of each month, premium, owner-only) sends a summary + `leads-YYYY-MM.csv` + `messages-YYYY-MM.csv` (UTF-8 BOM, RFC 4180, formula-injection neutralized) + `chats-YYYY-MM.html` (self-contained, print-CSS) through `report_jobs` — one bounded stage per tick, cursor resume, commit-then-side-effect. Owners get a toggle + "send now" (once/24 h). Media moved to a **private R2 bucket** (`media_assets` ledger + per-site byte accounting + 70/90/100% budget alerts + weekly orphan sweep + 400-day lifecycle net). Free extras from the competitor pass: the "still waiting" owner nudge (10 min unanswered, once per session), visitor 👍/👎 chat ratings, visitor country/device context, and hide-branding for premium.
- **One Telegram account ↔ one business on the free plan** (enforced in the auth path); `plan='premium'` lifts it — multiple businesses per Telegram account, and **team answering**: one business, multiple operators (owner + up to 9 members).
- **Team members open the Mini App too** (premium): the join welcome installs the dashboard in their ☰ menu, and the initData login issues an answer-only member session — chats, customers, report, roster; replies carry `via_member`. Membership + plan are re-verified on every request, so removal or downgrade pauses a member instantly. Ownership beats membership: a Telegram account running its own business sees its own dashboard.
- A user ID already bound to another chat can never be re-bound (anti-hijack, same rule as site claims).
- Abuse guards: registration 3/hour/IP, Mini App password logins 5/10min/IP (initData logins 30/10min/IP — one per app launch), password resets 5 requests + 10 confirms per 10 min/IP, passwords PBKDF2-SHA256 (100k iterations) — never stored or logged in plaintext.
- **Self-serve password reset**: `/reset/` sends a 6-digit code to the account's bound Telegram chat (no email provider, no new secret); the code is stored as an HMAC, lives 15 minutes, and five wrong entries kill it. A signed-in owner changes the password from **Home → 🔑 Password** (current password required).
- **Premium is self-serve, three ways**: **manual bKash** (Pass 21, primary for Bangladesh — the buyer sends the fee to the operator's bKash number by hand, submits the TrxID + time at `/premium/`, and the operator verifies from Telegram with one tap); **prepaid codes** (`node scripts/mint-premium.mjs`, redeemed in the Mini App's **Team** tab — instant, one code = one business, once); **online checkout** (`/premium/` + `PREMIUM_CHECKOUT_URL` → provider webhook applies the upgrade automatically). All three write the same `premium_codes` audit trail.
- Visitors can volunteer name/email/phone in the widget ("＋ Contact details") — stored on the visitor row, shown in dashboards and transcripts.

## The one invariant (R1)

One visitor message = one Telegram notification per recipient = one stored anchor per recipient. Owner replies route **only** by `reply_to_message.message_id → chat_messages.telegram_message_id`, scoped to the site; team members route by their own `message_anchors` row, keyed to their own chat. Misrouted/broadcast replies are structurally impossible, not merely guarded.

## Develop

```bash
npm install
npm run dev        # wrangler dev on localhost
npm test           # vitest, in the Workers runtime (needs nothing remote)
npm run typecheck
```

## Deploy (from scratch)

```bash
npx wrangler d1 create standby-db          # put database_id into wrangler.jsonc
npx wrangler kv namespace create CACHE     # put id into wrangler.jsonc
npx wrangler secret put MASTER_SECRET      # openssl rand -hex 32
npx wrangler secret put IP_PEPPER          # openssl rand -hex 32
npx wrangler secret put AUTH_BOT_TOKEN     # a Telegram bot that DMs magic links
npx wrangler secret put SHARED_WEBHOOK_SECRET   # openssl rand -hex 24 (shared-bot webhook)
npx wrangler secret put PAYMENT_WEBHOOK_SECRET  # openssl rand -hex 24 (payments webhook)
npx wrangler d1 migrations apply standby-db --remote
npx wrangler deploy
```

- `vars.WORKER_HOST` in `wrangler.jsonc` must match the public origin (webhook URLs and embed snippets are built from it). For this deployment: `https://standby.im` (the `try.` subdomain stays as a permanent alias).
- Custom domain: Workers → your worker → Settings → Domains & Routes → add `standby.im` plus the `try.standby.im` alias (zone `standby.im` must be on the same Cloudflare account).
- Full self-host walk-through: [docs/self-hosting.md](docs/self-hosting.md).
- Two bot modes:
  - **Shared bot (default)**: the deployment bot (`AUTH_BOT_TOKEN` = @standbyimbot) carries every shared site's chats. One webhook (`/api/telegram-shared-webhook`, secret `SHARED_WEBHOOK_SECRET`), tenant-scoped by chat id. Owners press Start — no token, no webhook per site.
  - **Bring your own bot (optional)**: paste a BotFather token; it's sealed at rest (AES-GCM under `MASTER_SECRET`) and gets its own per-site webhook with a per-site secret.

## Configuration reference

`wrangler.jsonc` keys (one line each):

| Key | Meaning |
|---|---|
| `name` | Worker name (`standby-core`) |
| `main` | Entrypoint: `src/index.ts` (router + cron) |
| `compatibility_date` | Workers runtime pin |
| `assets.directory` | Static bundle: widget, iframe app, dashboard SPA, brand, 404 |
| `assets.binding` | `ASSETS` — how the router falls through to files |
| `assets.not_found_handling` | `404-page` → serves `public/404.html` for unmatched paths |
| `assets.run_worker_first` | `[/api/*, /admin/*]` — dynamic routes must invoke the Worker |
| `vars.WORKER_HOST` | Public origin used to build webhook URLs and snippets |
| `vars.PREMIUM_CHECKOUT_URL` | Optional (Pass 11): provider checkout link the `/premium/` Buy button opens — must be `https:`; unset → the page shows its fallback |
| `vars.PREMIUM_PRICE_LABEL` | Optional: free-form price line on `/premium/`, e.g. `৳500 / month` |
| `vars.BKASH_NUMBER` | Optional (Pass 21): the bKash receiving number shown on `/premium/` — buyers Send Money to it by hand |
| `vars.BKASH_TYPE` | Optional: `personal` (Send Money, default) or `agent` (Cash Out) |
| `vars.OPERATOR_CHAT_ID` | Optional (Pass 21): numeric Telegram chat id — bKash claim cards arrive there with ✅/❌ buttons; `/bkash` to the bot lists the queue |
| `d1_databases[0]` | `DB` → `standby-db` (source of truth) + `migrations_dir` |
| `kv_namespaces[0]` | `CACHE` → read-mostly site-config cache |
| `durable_objects` | `SESSION_ROOM` (SessionRoom) + `IP_GUARD` (IpGuard) |
| `migrations[0]` | `v1` — declares both DO classes SQLite-backed |
| `triggers.crons` | `*/1 * * * *` — outbox drain + stats rollup + dedupe prune |

Secrets (`wrangler secret put`, never in the file): `MASTER_SECRET` (cookie signing + token sealing), `IP_PEPPER` (IP hash salt), `AUTH_BOT_TOKEN` (auth bot **and** shared chat bot), `SHARED_WEBHOOK_SECRET` (shared webhook verification), `PAYMENT_WEBHOOK_SECRET` (payments webhook — upgrade authority).

Dashboard settings (site → Configure): `greeting`, `accent_color`, `position` (bottom-left/right), `offline_hours` (UTC `HH:MM-HH:MM`), `domain` (card label), pause toggle; site-level: reset-connection (rotates the per-site webhook secret), delete (cascades).

## Operations

- **Health:** `GET /api/health` → `{ok, db, ts}`. Point any free uptime monitor at it.
- **Outbox:** cron `*/1 * * * *` drains `pending_notifications` (exponential backoff, 24 h horizon; unclaimed-site messages retry at 5-min cadence until claimed, then park at 24 h). Parked rows are never silent: the Mini App's Home tab shows a warning card with each row's reason and one-tap **replay**/**dismiss** (owner-only, `GET /admin/api/outbox`).
- **Logs:** every request prints one structured line `{route, site_id, ms, status}` — no tokens, no message text, no IPs.
- **Measured capacity (load test):** `npm test` runs the synthetic load test (`tests/load.test.ts`) — real handlers, real D1, data-driven index audit. Measured (Pass 23 re-measure: the `chat_msg_site_time` index adds +1 per message INSERT in exchange for removing the per-message quota COUNT scan): **10 rows_written per visitor message, 21 per full round-trip** → at D1's free-tier cap of 100k rows_written/day: **~4,700 round-trips or ~10,000 visitor messages/day, measured by our load test; your workload varies.** Counters live in DOs; KV is read-mostly; media rides R2 (1 R2 put per upload, zero KV writes).

## FAQ

**Is my data mine?** Yes. Self-hosted, it's your D1 database — export any table with one `wrangler d1 execute --json`. Hosted at standby.im, the same schema backs the CSV exports in your dashboard. No third-party analytics, no message content outside your own deployment and Telegram.

**Telegram is banned in my country — now what?** Then Standby can't work for you *as an owner*: the inbox is Telegram, and no proxy trick changes that. Your **visitors** are unaffected either way (the widget never touches Telegram). If your country blocks Telegram only on some networks, the Telegram desktop/mobile apps on a reachable network still work.

**Why Telegram, not WhatsApp?** The Bot API: free webhooks (WhatsApp Business charges per conversation), unlimited bots, per-message routing ids, and it's already installed on the phones of the people who answer. WhatsApp's API needs business verification and pricing per message — the opposite of Standby's economics.

**Does my visitor need Telegram?** No. The widget is an ordinary website chat. Visitors never see, know about, or need Telegram — only the site owner does.

**What happens at the limits?** Free-tier caps reset 00:00 UTC. Workers' 100k requests/day throws Error 1027 until reset; D1's 100k rows-written is the binding one (~4,700 round-trips/day, measured). The escape hatch is one $5/month plan line — see the [table](docs/self-hosting.md#leave-the-free-tier-table-exact-numbers). The PRODUCT limits: free plan = 100 visitor messages/day + 20 photos/day (soft-fail: stored, flagged, owner notified once; premium = fair use). Operator override: a non-default `owner_quotas.messages_per_day` row wins (see troubleshooting.md).

**How long are my chats kept?** Free: 15 days for chats and leads, 7 days for photos — auto-deleted, with a once-a-week Telegram warning before anything goes. Premium: 365 days. A downgrade keeps the Premium window for a 14-day grace, then Free windows apply (notified at the switch and 2 days before it ends). Your own Telegram chat always keeps its own copy — retention only affects what Standby stores. See `/privacy/`.

**What's in the monthly report?** (Premium) A Telegram summary — conversations, messages, new leads, median first-reply time, busiest day, media received — plus `leads-YYYY-MM.csv` and `messages-YYYY-MM.csv` (UTF-8 with BOM so Bangla opens correctly in Excel/Sheets, RFC 4180 quoting, formula-injection neutralized) and `chats-YYYY-MM.html` (self-contained, prints cleanly — Save as PDF from the browser). Only the owner's chat, never members. Toggle it or re-send ("Send last month's report now", once per 24 h) from the Home tab.

**What if Telegram is down or I blocked the bot — do messages get lost?** No. Every visitor message is committed to D1 *before* any Telegram call (commit-then-side-effect). If the notification can't go out — Telegram outage, blocked bot, unclaimed site — it retries with backoff for ~24 h and then parks on the Mini App's Home tab as a warning card showing exactly why (reason, visitor, snippet). One tap on **Send now** replays it once the cause is fixed; **Dismiss** stops retrying a row that can never deliver. The visitor's message sits in the transcript the whole time.

**Can my team answer too?** Yes — that's **team answering**, the premium plan's headline feature. One business, multiple operators: the owner creates an invite link in the Mini App's **Team** tab, each colleague sends the code to the bot, and from then on everyone gets the customer notifications in their own Telegram, replying under any card reaches that exact visitor (the transcript shows who answered via `via_member`). Members open the same Mini App from their Telegram (☰ menu — signed in automatically, no password) to read chats, answer with `via_member` attribution, and see customers and the report — but never the invite, settings, or other sites. Owner + up to 9 members. On the free plan it's one owner chat per bot. And if one Telegram account runs its own business AND joined a team, the Mini App header shows a ⇅ mark to switch between workspaces (own = full owner view, team = answering view) — access is re-verified on every switch.

**I forgot my password — do I need the operator?** No. Open `/reset/` (or the link under the Mini App login form), enter your user ID, and a 6-digit code lands in the Telegram chat bound to that account. Enter it with a new password on the same page — you are signed in immediately. The code is stored as an HMAC, lives 15 minutes, and five wrong entries cancel it. Signed in already? Change it from **Home → 🔑 Password** (current password required).

**How do I get premium without talking to anyone?** Three self-serve paths. **bKash** (primary in Bangladesh): open `/premium/` (the Team tab's **Get Premium →** button links there with your user id prefilled), Send Money to the shown bKash number, then submit the TrxID + time from the confirmation SMS — as soon as the operator verifies the payment, premium activates and you get a Telegram message. **Prepaid code**: the operator mints them (`node scripts/mint-premium.mjs`), you enter the code in the Mini App's **Team** tab and the business upgrades instantly — one code upgrades one business, once. **Online checkout**: the Buy button on `/premium/` opens the provider's hosted checkout — the operator wires it by setting `PREMIUM_CHECKOUT_URL`; the provider's webhook then applies the upgrade automatically. See [docs/troubleshooting.md](docs/troubleshooting.md).

**How do AI agents install Standby?** Standby speaks agent natively: `GET /api/agent/manifest` is a machine-readable spec any AI can follow, `/api/agent/v1/*` is a Bearer-key REST API (site info, snippet, config, test message, verify-install, health), and `/mcp` is a stateless streamable-HTTP MCP server with 7 `standby_*` tools. Owners generate an API key (`sbk_…`, HMAC-hashed, one per account, rotate/revoke anytime) in the Mini App **Team** tab → 🤖 Install with AI, and copy the ready-made prompt from **/install/**. The agent injects the snippet, configures the greeting, verifies the page, and sends a live test message to the owner's Telegram.

**Do you store file contents?** The chat carries photos on EVERY plan (compressed ≤1 MB on Free, full quality ≤2 MB on Premium) and voice notes, PDF files and video on Premium, both directions (Pass 17 + 19 + 22 + 23). Visitor images are compressed in the browser (≤1600px JPEG ladder to the plan's cap, EXIF stripped); voice notes are recorded by the visitor's own MediaRecorder (Firefox's OGG/Opus reaches Telegram as a true voice note, Chrome/Safari recordings as a playable audio file); PDFs ride through as-is; video up to 8 MB (MP4/MOV/WebM-with-video-track, sniffed by bytes) plays inline in the visitor's panel and arrives over Telegram's `sendVideo`. Owner-side media arrives through Telegram's getFile (photos: the largest Telegram variant that fits the plan cap — on Free a smaller variant is picked automatically; video over 8 MB is refused with an honest explanation; the caption still goes as text). Bytes live in a **private R2 bucket** under `site/<site_id>/<yyyy>/<mm>/<id>` (no plan in the key) with a `media_assets` D1 ledger row and per-site byte accounting — never a public URL. Legacy Pass 17–22 media still lives in KV under `media:<id>` until its 90-day TTL. Everything serves over capability URLs (`/api/media/:id`, immutable, edge-cached, Range → 206). Retention is the pruner's job: 15/7 days Free, 365 days Premium — and your own Telegram chat keeps its copy regardless. If a kind can't be delivered at all (stickers, animations, non-PDF documents), the owner gets an honest explanation card — never silence, never a broadcast.

**How do I uninstall cleanly?** Remove the snippet tag; dashboard-delete each site (drops webhooks, cascades config/sessions/messages/visitors); self-hosters then `wrangler delete` + `wrangler d1 delete` + `wrangler kv namespace delete` and call `deleteWebhook` on any bot you brought. Full steps: [troubleshooting.md](docs/troubleshooting.md).

## Owner quickstart (after deploy)

1. Open `/register/` → business name, logo, password → you get your user ID (`sb-…`).
2. Open the bot in Telegram (button on the confirmation page), send the user ID — the bot welcomes you with your logo and a **📊 Open dashboard** button.
3. Paste the snippet from the confirmation page onto your site.
4. Visitor messages arrive as Telegram cards; **reply under a card** and the answer reaches that exact visitor (live via WebSocket, else on next poll).
5. The 📊 button (or the bot's ☰ menu) opens your Mini App dashboard — sign in with the user ID + password: chat counts, history, reports, customer details.
6. Alternative (still works): dashboard at `/admin/` — sign in with your `@handle` via magic link; the wizard supports an optional BotFather token for a branded own bot.

**Lost your user ID?** It's in the bot's welcome message (open @standbyimbot), and in the site dashboard under your site.
