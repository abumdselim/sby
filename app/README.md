# Standby (app) — Cloudflare Worker

Website chat widget whose inbox is Telegram. One Worker, D1 (source of truth), KV (read cache), two Durable Object classes (WebSocket push + rate counters), static assets (widget + dashboard). External dependency: the Telegram Bot API only. Runs on the Cloudflare free tier at small scale.

The full engineering blueprint lives in the repo root (`../README_BLUEPRINT.md`, SDD, build guide, prompt series). This README covers **running, deploying, and operating this app**.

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
  migrations/                0001 schema · 0002 webhook+outbox · 0003 admin · 0004 login
  public/
    widget.js                embed loader (one script tag)
    widget/                  iframe chat app (vanilla JS)
    admin/                   dashboard SPA (hash routing, vanilla JS)
    index.html               landing · 404.html
  tests/                     vitest suite, in-Workers runtime (22 tests)
  WORKLOG.md                 phase-by-phase build log (P0–P7)
  docs/troubleshooting.md    operator + owner runbook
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
- Two bot modes:
  - **Shared bot (default)**: the deployment bot (`AUTH_BOT_TOKEN` = @standbyimbot) carries every shared site's chats. One webhook (`/api/telegram-shared-webhook`, secret `SHARED_WEBHOOK_SECRET`), tenant-scoped by chat id. Owners press Start — no token, no webhook per site.
  - **Bring your own bot (optional)**: paste a BotFather token; it's sealed at rest (AES-GCM under `MASTER_SECRET`) and gets its own per-site webhook with a per-site secret.

## Operations

- **Health:** `GET /api/health` → `{ok, db, ts}`. Point any free uptime monitor at it.
- **Outbox:** cron `*/1 * * * *` drains `pending_notifications` (exponential backoff, 24 h horizon; unclaimed-site messages retry at 5-min cadence until claimed, then park at 24 h).
- **Logs:** every request prints one structured line `{route, site_id, ms, status}` — no tokens, no message text, no IPs.
- **Limits (free tier):** counters live in DOs; KV is read-mostly; planning capacity ≈ 10k messages/day across sites (binding limit is D1 rows-written, incl. index maintenance).

## Owner quickstart (after deploy)

1. Dashboard → sign in with your `@handle` → magic link lands in Telegram (press Start on the bot once first).
2. New site → **leave the token field empty** (our bot serves you) → Continue.
3. Open the deep link, press Start in Telegram — the site is now claimed for your chat.
4. Configure greeting/color/position/offline hours → copy the embed snippet onto your site.
5. Visitor messages arrive as Telegram cards; **reply under a card** and the answer reaches that exact visitor (live via WebSocket, else on next poll).
6. (Optional) want replies from your own branded bot? Re-add the site with a BotFather token instead.
