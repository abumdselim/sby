# Standby — Self-Hosting Guide

For developers self-hosting the whole thing on a free Cloudflare account.
Non-technical owner? Start at [getting-started.md](getting-started.md) instead.

## Prerequisites

- **Node 20+** (wrangler 4 requires it)
- A **free Cloudflare account** (no card required; every binding below is free-tier-legal)
- A **Telegram account** (to create one bot via [@BotFather](https://t.me/BotFather))
- **Your own domain** on that Cloudflare account (for the custom hostname) — optional if `workers.dev` is enough for you

## The 8 steps, clone → first message

**1. Clone and install.**
```bash
git clone https://github.com/abumdselim/sby.git
cd sby/app
npm install
```
*Everything below runs from `sby/app/`.*

**2. Create the D1 database.**
```bash
npx wrangler d1 create standby-db
```
The command prints a `database_id`. Put it into `wrangler.jsonc` → `d1_databases[0].database_id` (replacing the placeholder that points at our deployment).

**3. Create the KV namespace.**
```bash
npx wrangler kv namespace create CACHE
```
Same deal: the printed `id` goes into `wrangler.jsonc` → `kv_namespaces[0].id`.

**4. Set the three secrets.** Each one is `openssl rand -hex 32` output, pasted when prompted:
```bash
npx wrangler secret put MASTER_SECRET   # cookie signing + bot-token sealing
npx wrangler secret put IP_PEPPER       # salt for per-site IP hashes
npx wrangler secret put AUTH_BOT_TOKEN  # a Telegram bot that DMs magic links
```
`AUTH_BOT_TOKEN` comes from @BotFather (`/newbot`). This bot is also the **shared bot** that carries customer chats for sites created without their own token, so give it a nice name — your users will see it.

**5. Point `vars.WORKER_HOST` at your origin** in `wrangler.jsonc` — e.g. `"https://chat.yourdomain.com"`. Webhook URLs and embed snippets are built from it, so this must match the public URL exactly.

**6. Apply migrations to remote D1, then deploy.**
```bash
npx wrangler d1 migrations apply standby-db --remote
npx wrangler deploy
```

**7. Attach the custom domain.** Cloudflare dashboard → Workers → `standby-core` → Settings → Domains & Routes → add `chat.yourdomain.com` (the zone must live on the same account). Then set the shared bot's webhook:
```bash
SECRET=$(openssl rand -hex 24)
npx wrangler secret put SHARED_WEBHOOK_SECRET   # paste $SECRET
curl -s "https://api.telegram.org/bot<AUTH_BOT_TOKEN>/setWebhook" \
  -d 'url=https://chat.yourdomain.com/api/telegram-shared-webhook' \
  -d "secret_token=$SECRET" \
  -d 'allowed_updates=["message"]' -d 'drop_pending_updates=true'
```

**8. Create your first site and send the first message.** Open `https://chat.yourdomain.com/admin/`, sign in with your Telegram `@handle` (the auth bot DMs you the link — press **Start** on it first), create a site with an **empty token field** (that means: served by your shared bot), press Start in Telegram, paste the snippet on any page — and message yourself from another browser. The reply you type under that notification lands back in the visitor's chat window.

## Verify it's alive

```bash
curl -s https://chat.yourdomain.com/api/health
# {"ok":true,"db":true,"ts":"..."}
npx wrangler tail standby-core   # one JSON line per request: {route, site_id, ms, status}
```

## Leave-the-free-tier table (exact numbers)

The free tier is the prod tier for a small site — until it isn't. Every cap below is a Cloudflare-documented free-plan daily limit; "binds at" is measured/derived from our [synthetic load test](../tests/load.test.ts) (9 rows_written per visitor message, 19 per full round-trip):

| Daily cap (free plan) | Error when breached | What Standby uses it for | Binds at |
|---|---|---|---|
| Workers **100,000 requests** | Error 1027 | 1 request per message send; adaptive poll (5–40 s, paused when hidden); 1,440 cron ticks | ~25,000 messages/day |
| D1 **100,000 rows written** (index maintenance counts) | `Network connection lost` / insert failures | **The binding limit**: 9 rows/message, 19 rows/round-trip, measured | ~5,300 round-trips/day |
| D1 **5,000,000 rows read** | read failures | history loads, dashboards, CSV exports (server-paged) | far above the write cap |
| KV **1,000 writes** | write failures | site-config cache is read-mostly; counters never live in KV | effectively never |
| DO **100,000 requests** | 429s from DOs | 2 DO calls per message (rate windows) | ~50,000 messages/day |
| DO **13,000 GB-seconds** | 429s from DOs | hibernating sockets cost ~0 duration | effectively never |

**The escape hatch is one line:** Workers Paid at $5/month lifts every cap above to paid-plan levels (and D1's write cap to 25M rows/day). No re-architecture, no code change, no redeploy.

## Bot topology recap

- **Shared bot (default):** the `AUTH_BOT_TOKEN` bot carries every site created with an empty token. One webhook (`/api/telegram-shared-webhook`), tenant-scoped by chat id. Owners just press Start.
- **Own bot (optional):** a site created with a BotFather token gets its own per-site webhook (`/api/telegram-webhook/<site_key>`, per-site secret, `drop_pending_updates` on every registration). The token is sealed at rest (AES-GCM under `MASTER_SECRET`).
