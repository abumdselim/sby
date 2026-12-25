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
                             outbox math, ratelimit contracts, sanitize
    handlers/
      telegramWebhook.ts     verify → dedupe → /start claim | reply router (R1)
      chatApi.ts             visitor bootstrap/send/poll (idempotent, cookie sessions)
      wsUpgrade.ts           WebSocket upgrade → SessionRoom DO
      adminApi.ts            dashboard API: magic-link auth, wizard, sites, customers
      scheduled.ts           cron: outbox drain, stats rollup, dedupe prune
      health.ts              GET /api/health
    do/
      sessionRoom.ts         SessionRoom DO (hibernating WS, event log, rate windows)
      ipGuard.ts             IpGuard DO (per-IP sliding window)
  migrations/                0001 schema · 0002 webhook+outbox · 0003 admin · 0004 login · 0005 shared bot · 0006 write-diet
  public/
    widget.js                embed loader (one script tag)
    widget/                  iframe chat app (vanilla JS)
    admin/                   dashboard SPA (hash routing, vanilla JS)
    index.html               landing · 404.html
  tests/                     vitest suite, in-Workers runtime (37 tests incl. the load test)
  WORKLOG.md                 phase-by-phase build log (P0–P7 + passes 2–3)
  docs/                      getting-started · self-hosting · customizing · telegram-best-practices · api · troubleshooting · launch-runbook
```

## The one invariant (R1)

One visitor message = one Telegram notification = one stored `telegram_message_id`. Owner replies route **only** by `reply_to_message.message_id → chat_messages.telegram_message_id`, scoped to the site. Misrouted/broadcast replies are structurally impossible, not merely guarded.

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
npx wrangler d1 migrations apply standby-db --remote
npx wrangler deploy
```

- `vars.WORKER_HOST` in `wrangler.jsonc` must match the public origin (webhook URLs and embed snippets are built from it). For this deployment: `https://try.standby.im`.
- Custom domain: Workers → your worker → Settings → Domains & Routes → add `try.standby.im` (zone `standby.im` must be on the same Cloudflare account).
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
| `d1_databases[0]` | `DB` → `standby-db` (source of truth) + `migrations_dir` |
| `kv_namespaces[0]` | `CACHE` → read-mostly site-config cache |
| `durable_objects` | `SESSION_ROOM` (SessionRoom) + `IP_GUARD` (IpGuard) |
| `migrations[0]` | `v1` — declares both DO classes SQLite-backed |
| `triggers.crons` | `*/1 * * * *` — outbox drain + stats rollup + dedupe prune |

Secrets (`wrangler secret put`, never in the file): `MASTER_SECRET` (cookie signing + token sealing), `IP_PEPPER` (IP hash salt), `AUTH_BOT_TOKEN` (auth bot **and** shared chat bot), `SHARED_WEBHOOK_SECRET` (shared webhook verification).

Dashboard settings (site → Configure): `greeting`, `accent_color`, `position` (bottom-left/right), `offline_hours` (UTC `HH:MM-HH:MM`), `domain` (card label), pause toggle; site-level: reset-connection (rotates the per-site webhook secret), delete (cascades).

## Operations

- **Health:** `GET /api/health` → `{ok, db, ts}`. Point any free uptime monitor at it.
- **Outbox:** cron `*/1 * * * *` drains `pending_notifications` (exponential backoff, 24 h horizon; unclaimed-site messages retry at 5-min cadence until claimed, then park at 24 h).
- **Logs:** every request prints one structured line `{route, site_id, ms, status}` — no tokens, no message text, no IPs.
- **Measured capacity (load test):** `npm test` runs the synthetic load test (`tests/load.test.ts`) — real handlers, real D1, data-driven index audit. Measured: **9 rows_written per visitor message, 19 per full round-trip** → at D1's free-tier cap of 100k rows_written/day: **~5,300 round-trips or ~11,100 visitor messages/day, measured by our load test; your workload varies.** Counters live in DOs; KV is read-mostly.

## FAQ

**Is my data mine?** Yes. Self-hosted, it's your D1 database — export any table with one `wrangler d1 execute --json`. Hosted at try.standby.im, the same schema backs the CSV exports in your dashboard. No third-party analytics, no message content outside your own deployment and Telegram.

**Telegram is banned in my country — now what?** Then Standby can't work for you *as an owner*: the inbox is Telegram, and no proxy trick changes that. Your **visitors** are unaffected either way (the widget never touches Telegram). If your country blocks Telegram only on some networks, the Telegram desktop/mobile apps on a reachable network still work.

**Why Telegram, not WhatsApp?** The Bot API: free webhooks (WhatsApp Business charges per conversation), unlimited bots, per-message routing ids, and it's already installed on the phones of the people who answer. WhatsApp's API needs business verification and pricing per message — the opposite of Standby's economics.

**Does my visitor need Telegram?** No. The widget is an ordinary website chat. Visitors never see, know about, or need Telegram — only the site owner does.

**What happens at the limits?** Free-tier caps reset 00:00 UTC. Workers' 100k requests/day throws Error 1027 until reset; D1's 100k rows-written is the binding one (~5,300 round-trips/day, measured). The escape hatch is one $5/month plan line — see the [table](docs/self-hosting.md#leave-the-free-tier-table-exact-numbers). Owner quotas (3 sites, 1,000 messages/day) soft-fail: messages store, notifications pause.

**Can my team answer in one group?** Not today. One site = one owner chat (the chat id is the tenant key — that's what makes cross-tenant leaks structurally impossible). Group routing is the most-requested roadmap item; until then, the dashboard reply box lets a colleague answer from the same account.

**Do you store file contents?** There's no upload path: the widget is text-only, so nothing to store. Files sent to Telegram by the owner stay in Telegram — Standby stores only text and never proxies media.

**How do I uninstall cleanly?** Remove the snippet tag; dashboard-delete each site (drops webhooks, cascades config/sessions/messages/visitors); self-hosters then `wrangler delete` + `wrangler d1 delete` + `wrangler kv namespace delete` and call `deleteWebhook` on any bot you brought. Full steps: [troubleshooting.md](docs/troubleshooting.md).

## Owner quickstart (after deploy)

1. Dashboard → sign in with your `@handle` → magic link lands in Telegram (press Start on the bot once first).
2. New site → **leave the token field empty** (our bot serves you) → Continue.
3. Open the deep link, press Start in Telegram — the site is now claimed for your chat.
4. Configure greeting/color/position/offline hours → copy the embed snippet onto your site.
5. Visitor messages arrive as Telegram cards; **reply under a card** and the answer reaches that exact visitor (live via WebSocket, else on next poll).
6. (Optional) want replies from your own branded bot? Re-add the site with a BotFather token instead.
