# Standby — Troubleshooting

Two audiences: **site owners** (using the widget) and **operators** (running the deployment).

## Owners

**"N notifications not delivered" on my dashboard (outbox card).**
A visitor message reached Standby but its Telegram notification keeps failing. Nothing is lost — the message sits in the transcript — only the notification retries. Open the card on the Mini App's Home tab: each row shows the reason and two buttons. Common reasons: `Forbidden: bot was blocked by the user` (you blocked the bot — unblock it in Telegram, then **Send now**); `site unclaimed` (a message arrived before you pressed Start — press Start, it delivers automatically within ~5 min); a regenerated own-bot token (**Reset connection** on the site, then **Send now**). Retries run with exponential backoff for ~24 h; after 12 attempts the row is *parked* (shown on the card) and only replays when you tap **Send now**. **Dismiss** stops retrying one row forever — use it when the row can never deliver (visitor gone, bot blocked for good). The card disappears on its own once every row has delivered or been dismissed.

**A visitor message never arrived in Telegram.**
Check the dashboard: the site row must say **connected**, not **setup**. If it says setup, open the wizard's Start link again (shared sites: the link opens @standbyimbot with your site key — just press Start; own-bot sites: same, on your own bot). Messages that arrived while the site was unclaimed are not lost — they sit in the outbox queue and deliver after you claim (within ~5 minutes).

**"I stopped getting notifications" — the daily message limit (Pass 22).**
The **Free plan** carries 100 visitor messages per UTC day. The 101st message onward is still **stored** — read and reply to it in the dashboard — it just doesn't land in Telegram until 00:00 UTC. You're warned once at 80% (message 80) and once at the limit; the transcript marks those messages *"not notified — daily limit"*. **Premium** has no visible limit (a fair-use cap of 2,000/day per business; the notice for that one mentions support, not an upgrade). Nothing is ever lost in either case, and **your replies never count** — only visitor messages do. The Home tab's usage meter (`37 / 100 today`) is the live number.

**What can visitors and I exchange through the chat? (Pass 23: photos on every plan)**
**Free plan: text + photos, both directions** (photos are compressed to fit; 20 photos per business per day). On **Premium**: full-quality photos with no daily photo guard, plus voice notes, PDF files and video — both directions. Visitors attach images (auto-compressed client-side), record voice notes with the 🎙 button (up to 2 minutes), attach PDFs via 📎 → File and short clips (up to 8 MB) via 📎 → Video; the 🎙/File/Video options simply don't appear on a free site's widget. Owners reply under a notification with any of the same — **photos work on Free too** (Telegram offers several sizes; Standby sends the largest one that fits the 1 MB free cap). A video over 8 MB is refused with an honest explanation (the caption still goes as text). Anything else (stickers, animations, non-PDF documents) can't be forwarded: the bot tells you so instead of silently dropping it. If a visitor's browser is very old the 🎙 button simply doesn't appear (no MediaRecorder), and old Safari versions that can't play Ogg/Opus show an open-download link for voice notes instead of an inline player.

**"Old chats disappeared" — data retention (Pass 23).**
That's by design. **Free**: chats, leads and conversations are kept **15 days**, photos **7 days** — then deleted automatically. Standby warns you in Telegram **once a week** while anything is about to be deleted. **Premium**: everything is kept **365 days**. In between (a downgrade), your Premium window is kept for a **14-day grace**, then Free windows apply — you're notified at the switch and 2 days before the grace ends. What is NEVER deleted: the messages and media already delivered to your **own Telegram chat** — retention only affects what Standby stores (widget history, dashboard, leads, media files). Aggregated daily counters survive too.

**"No monthly report" — checklist (Premium).**
1. Plan must be premium (the report is a Premium perk — on Free the Home card shows it with a Premium tag). 2. The **Monthly report in Telegram** toggle must be ON (Home tab, owner view). 3. The report runs on the **1st–2nd of each month** (UTC) for the previous month; an empty month sends just one line ("No conversations in …"). 4. Check the delivery health: `SELECT * FROM report_jobs` — `status` pending/sending/sent/failed + `attempts`. A `failed` row means Telegram rejected the files after 6 attempts; **"Send last month's report now"** (Home tab) re-runs it through the same pipeline (rate-limited once per 24 h). 5. The report goes to the OWNER's chat only — never team members. Files: `leads-YYYY-MM.csv` + `messages-YYYY-MM.csv` (UTF-8 with BOM — Excel shows Bangla correctly) and `chats-YYYY-MM.html` (opens in any browser; print or Save as PDF from there).

**A visitor rated the chat 👍/👎 — where do I see it?**
The Home tab's stat grid shows the average rating with its count (Pass 23, free on every plan). The rating appears in the visitor's panel after your first real reply; they can switch their thumb once.

**A visitor's voice note reached me as an audio file, not a voice bubble.**
Telegram only renders a true voice note (with waveform) for Opus-in-OGG audio. Firefox's recorder produces exactly that; Chrome/Edge/Android produce WebM — Standby sends those via sendAudio so they still arrive playable, just as an audio player. Nothing is lost either way.

**My voice/photo/PDF/video reply didn't reach the visitor.**
First check the kind: **photos work on Free** (≤1 MB); voice notes, files and video are Premium — on a free site their caption (if any) is delivered as a normal text reply and the bot explains why, nothing is downloaded. On Premium, same rules as text replies: it must be sent **directly under the customer's notification card**. Large files over 2 MB (video: 8 MB) can't ride through — the visitor gets the caption text with an emoji marker (📷 / 🎙 / 📎 / 🎬) and you can re-send the content another way. A PDF under 2 MB arrives as a tappable file card; a video under 8 MB arrives as a playable clip in their chat window.

**When does the visitor see "typing…" under my reply?**
While you compose in the Mini App's reply box, and while a voice/photo/PDF reply is still being fetched from Telegram — those are the genuine signals Standby broadcasts. One honest limitation: Telegram's Bot API never tells bots when a user starts typing, so a reply typed in the Telegram app itself can't light the indicator before it lands — it appears the moment it arrives (sub-second over the live socket), which is what "instant" costs there. Everything else in the panel is real-time: WebSocket push with reconnect, and the poll as a safety net.

**Why did the panel take a moment to open the FIRST time?**
The chat app (iframe) mounts on first open and connects its live socket then — a fresh page load is one round-trip. Reopening is instant: the panel stays mounted in the background (state, socket and scroll intact), so hide/show is pure animation, no reload ever happens.

**I replied in Telegram but the visitor didn't get it.**
You must reply **directly under the customer's notification card** (the “↩ Reply under this notification” hint marks it). A bare message typed into the chat goes nowhere — by design, so replies can never be broadcast to the wrong visitor. If you forwarded or deleted the card, the bot will tell you it couldn't match the reply.

**Everything worked, then stopped after I regenerated the bot token.**
A regenerated token invalidates the old one. Dashboard → site → **Reset connection** re-registers the webhook with the current token and a fresh secret. If the token itself changed, re-add the site with the new token.

**No sign-in link arrives when logging in.**
The auth bot can only DM people who pressed **Start** on it first. Open the auth bot in Telegram, press Start, then retry the login form. After 3 failed attempts from one network, there is a 10-minute cooldown (brute-force guard).

**Widget shows “We're away” during business hours.**
Offline hours are UTC. `23:00-07:00` means 11 PM–7 AM UTC. Adjust in the customizer, or clear the field.

**Visitor sees “You're sending fast — take a breath.”**
Rate limits: 10 messages/minute, 100/hour, 1000/day per visitor, plus 3 in the first 30 seconds of a new session. They auto-clear; nothing to fix.

**The widget's panel doesn't open on my site (or opens blank).**
Your site's Content-Security-Policy is blocking the iframe. The panel loads from your Standby deployment origin — allow it: `frame-src https://standby.im;` (the legacy `try.standby.im` alias keeps working for old installs). (and `script-src` for `widget.js`). If you set `frame-ancestors` very strictly, that affects the reverse direction and is not involved here. Test by temporarily removing the CSP header on one page.

**Hosts & aliases (Pass 24).** New installs use the apex `https://standby.im` everywhere — snippets, AI prompts, docs. `try.standby.im` and `www.standby.im` are **permanent aliases of the same Worker**: an old install carrying `baseUrl: "https://try.standby.im"` keeps working unchanged, and nothing about the widget, the APIs or media redirects between hosts. No new install surface should print `try.` — the apex is the one public origin.

**"Widget forgets the chat on refresh" — fixed in Pass 24, verify your snippet is current.**
The conversation lives in an iframe on *your* site — a third-party context where Safari (and Firefox) block or partition the session cookie, so the chat used to vanish on reload. Standby now carries a signed, site-bound session token instead: the conversation survives reload and navigation **within the same customer site** on every modern browser. If you still see it vanish: make sure your embed uses the current `widget.js` from `https://standby.im` (a very old cached copy may predate the fix), and that nothing on your site clears the iframe's storage. The token is HMAC-signed, expires after 30 days of no visits, and starting a fresh chat after that is normal.

**I changed the color/greeting but the widget still shows the old one.**
The customizer's preview renders the live config; the embed on your site fetches config at panel-open. A normal reload refreshes it — if your host caches JSON aggressively, hard-refresh or check that a proxy isn't caching `/api/chat/bootstrap` (it carries `set-cookie`, so CDNs should skip it).

**“Reconnecting…” chip stays on for a long time.**
The chip shows while the WebSocket retries. It is cosmetic — messages still flow via the poll fallback — and it disappears on the next successful push. If it never clears at all, a proxy on your host may be stripping the `Upgrade` header; the chat still works through polling.

**The CSV export only downloaded part of my customers.**
It doesn't truncate: the export is server-paged at 2,000 rows per page and streams until done. A very large customer base takes proportionally longer (and reads — not writes — D1). If a download stopped mid-file, just re-run it; it's a fresh read. Columns include the name plus the email/phone the visitor volunteered in the widget's contact-details form.

**Telegram shows “429: Too Many Requests” on the bot.**
Telegram paces bots at 1 message/second per chat; Standby queues sends behind that, and a Telegram-wide 429 uses the `retry_after` it sent. If you see sustained 429s, they're coming from another tool using the same bot token — give each tool its own bot (or let Standby's shared bot serve the site and keep your token for your other tool).

**How do I move off Standby (or export everything)?**
Nothing is locked in. Your data is three tables (`visitors`, `sessions`, `chat_messages`) in your own D1: `npx wrangler d1 execute standby-db --remote --command "SELECT * FROM chat_messages" --json`. CSV export from the dashboard covers customers. Then: delete the snippet, dashboard-delete each site (drops webhooks + cascades data), and if you're done with the deployment: `wrangler delete`, `wrangler d1 delete standby-db`, `wrangler kv namespace delete`, plus `deleteWebhook` on the bot if you brought your own.

**The Mini App says "wrong user ID or password".**
User IDs are lowercase (`sb-…`) — copy, don't retype. Five wrong attempts from one network = 10-minute cooldown. Forgot the password? It is self-serve: on the Mini App login card tap **"Reset it with a Telegram code"** (or open `/reset/`), enter your user ID, and a 6-digit code arrives in your Telegram chat — then set the new password on the same page. The code lives 15 minutes; five wrong entries cancel it. Nothing arrives? The account must be **bound** to your Telegram first (send your user ID to the bot); after 5 requests from one network there is a 10-minute cooldown.

**I want to change my password while signed in.**
Mini App → **Home** → **🔑 Password**: type the current password, then the new one twice. The current password is required, so a borrowed laptop is not enough.

**I lost my user ID.**
Open the bot — your user ID is in the welcome message it sent when you connected. The site dashboard lists it under your site too.

**"One Telegram account manages one business on the free plan."**
That's the free-plan rule: one Telegram account ↔ one business. To run a second business from the same Telegram (or add team members), you need the premium plan. If a code was issued to you, enter it in the Mini App's **Team** tab — the upgrade is instant and applies to that business. A different Telegram account can register its own business for free anytime.

**How do I add team members (team answering)?**
Mini App → **Team** tab → *Create invite link* → send the link (or the `tm-…` code) to your colleague in any chat. They open it, press Start, and every customer message arrives in their own Telegram too — replies under any card reach that exact visitor, and the transcript shows who answered. The join message also installs the dashboard in their chat's ☰ menu: they open the same Mini App, automatically signed in via Telegram (no password), with an answer-only view — chats, customers, report, and the roster (invite/settings stay yours alone). One code = one member, 24-hour expiry; create a fresh one for each person. Premium plan, owner + up to 9 members. On the free plan the Team tab explains the upgrade.

**A member can't open the dashboard.**
Check, in order: (1) they open it from the SAME Telegram account that joined — the ☰ menu in the bot chat or the 📊 button under the join message; (2) the business is still premium (a downgrade pauses member sessions instantly, like every other team feature); (3) they're still on the roster. Opened in a plain browser outside Telegram, the password gate appears — but member access needs Telegram's signature, so always open it from the bot chat.

**I own a business and also joined a team — can I answer the team from the dashboard?**
Yes. Your own dashboard stays the default when you open the Mini App, but if you operate more than one workspace the business name in the header shows a ⇅ mark — tap it to switch: your own business (full owner view) or the team (member view — answering chats, customers, the report). Switching re-checks your access every time, so if you're removed from the team or the plan changes, that workspace simply disappears from the list.

**A team member stopped getting messages.**
Either the owner removed them (Team tab → Remove), the business was downgraded from premium (all team features pause instantly — the owner can re-upgrade), or their copy is still retrying in the outbox (Telegram was slow; the cron drain catches up within minutes). Membership and plan are re-verified on every message, so nothing needs a manual sync. The same rule now covers the Mini App: a removed/downgraded member's dashboard session pauses on the next request (403 `member_forbidden`) and `GET /admin/api/session` reports `signed_in: false` — the app shows the gate again.

**I want a fresh start.**
Dashboard → site → Delete. This removes the webhook, then cascades: config, sessions, messages, visitors, outbox rows. Sites can be re-added immediately.

## Operators

**Media storage on R2 (Pass 23).** All NEW media goes to the PRIVATE bucket bound as `MEDIA_BUCKET` (created with:
```bash
npx wrangler r2 bucket create standby-media
npx wrangler r2 bucket create standby-media-preview   # dev + vitest (preview_bucket_name)
npx wrangler r2 bucket lifecycle add standby-media --expire-days 400   # the safety net: never cuts the 365-day premium window
```
); there is no public access and no r2.dev URL — bytes serve only through `/api/media/:id` (capability id, ledger-row check, Range → 206, nosniff). The `media_assets` D1 table is the ledger (retention + accounting + serve gate); `site_storage.media_bytes` is the per-site byte counter. Budget: `MEDIA_STORAGE_BUDGET_BYTES` (8 GB default in `src/lib/plan.ts`) against R2's 10 GB free tier — a Telegram alert goes to `OPERATOR_CHAT_ID` at 70% and 90% (otherwise logged + surfaced as `storage_bytes` on `/admin/api/report`); at 100% only VIDEO uploads are refused (photos keep working). A weekly cron sweep (Sunday 00:00 UTC) deletes R2 orphans with no ledger row; the 400-day lifecycle rule is the ultimate net. To re-check a site: `SELECT * FROM site_storage WHERE site_id = '…'` and `SELECT SUM(bytes), COUNT(*) FROM media_assets WHERE site_id = '…'`.

**Monthly report jobs (Pass 23).** `report_jobs` (PK site_id, month) is the whole story: `status` pending → sending → sent (or failed after 6 attempts), `cursor` summary → leads → messages → html → done, one bounded stage per cron tick, commit-then-side-effect (the cursor moves only after Telegram returns ok; a crash in the sub-second window between ok and the D1 update re-sends ONE file at most — chosen over a possible skip, documented in the worklog). Re-run a month: `UPDATE report_jobs SET status='pending', cursor=NULL, attempts=0, part=0 WHERE site_id='…' AND month='…'` — or just press **Send last month's report now**. Files > ~45 MB would split into numbered parts; the 20,000-row/file cap makes that effectively impossible (a bigger month truncates with an honest note row instead).

**Retention pruner (Pass 23).** Runs every cron tick, plan-aware via the Pass 22 resolver: Free = 15-day chats/leads + 7-day photos; Premium = 365; a downgrade's 14-day grace keeps Premium windows. Bounded: ≤2,000 message rows + their anchors per tick, chunked in 90-key DELETEs (D1's 100-variable cap), continuing next tick; sessions/leads ride indexed deletes (a deleted session cascades its residual messages). Worst-case daily delete budget: a site churning its full window deletes ≤2,000 chat rows + ≤2,000 cascade rows + anchors + media rows/tick — well inside the 100k/day D1 write budget. The once-per-7-days owner warning and the grace-end notice both dedupe through `quota_notices` (kinds `retention` / `grace_end`), purged after 8 days like the rest.

**"Still waiting" nudge (Pass 23).** A visitor message unanswered for 10 minutes gets the owner ONE reminder per session (`sessions.nudged_at` is the dedupe; ≤20 candidates/tick, sessions active in the last 2 h only). Silence it forever for a site by clearing the cron — the nudge rides the same trigger.

**Bot modes.** Sites are either **shared** (`is_shared=1`, served by @standbyimbot through `/api/telegram-shared-webhook`) or **own-bot** (per-site webhook `/api/telegram-webhook/<site_key>` with a per-site secret). The shared webhook's secret is the `SHARED_WEBHOOK_SECRET` Worker secret; registering it is:
```bash
curl -s "https://api.telegram.org/bot<AUTH_BOT_TOKEN>/setWebhook" \
  -d 'url=https://standby.im/api/telegram-shared-webhook' \
  -d 'secret_token=<SHARED_WEBHOOK_SECRET>' \
  -d 'allowed_updates=["message"]' -d 'drop_pending_updates=true'
```
Tenant isolation on the shared bot is structural: a reply routes only within `owner_chat_id = <that chat>` — another owner's anchor id simply does not exist in scope. Team members are the same construction one level down: their replies resolve only anchors keyed to their own `member_chat_id` (`message_anchors`), so neither cross-tenant nor cross-member routing can happen.

**Premium codes (self-serve upgrades).** Mint codes and hand them out like vouchers; the owner redeems one in the Mini App's **Team** tab and the business upgrades instantly.
```bash
cd app
node scripts/mint-premium.mjs 3 --note "invoice 1042" --remote
# without --remote it only prints the codes + SQL (dry run)
```
`premium_codes`: `code` (`pm-…`), `redeemed_by`/`redeemed_at` (one use), `revoked_at` (set it to kill an unredeemed code). Redeeming is owner-only and one code upgrades one business, once — two businesses racing the same code produce one winner.

**Connecting a payment provider (auto-premium).** The webhook receiver is deployed; wiring a provider is configuration only:
```bash
npx wrangler secret put PAYMENT_WEBHOOK_SECRET      # openssl rand -hex 24
```
Then point the provider's webhook at `https://standby.im/api/payments/webhook` with the header `X-Payment-Secret: <that secret>`, and map the purchase to the buyer's Standby `user_id` (`sb-…`) — e.g. collect the user id on your checkout page and put it in the event payload `{event_id, user_id, note?}`. Providers retry webhooks; `event_id` is the dedupe key, so replays are acked (`duplicate:true`) and never double-apply. `404` responses mean the `user_id` mapping is wrong (fix it — the provider will retry). Manual fallback is always available: mint a code (above) and send it to the buyer. Ledger: `payment_events` (one row per accepted payment) + the pre-redeemed row in `premium_codes` carrying `payment:<event_id>` in its note. The secret carries upgrade authority — rotate it the same way as `SHARED_WEBHOOK_SECRET`.

**The Buy button (Pass 11).** `/premium/` is live — it explains premium, shows the price, and asks the buyer to enter their `user_id` at checkout (the Mini App Team tab links there as `/premium/?user=<their id>`). It reads one public endpoint, `GET /api/premium/checkout`, which serves two optional non-secret Worker vars. When your provider checkout is ready, set them and the button appears with no code change:
```bash
npx wrangler deploy --var 'PREMIUM_CHECKOUT_URL:https://buy.stripe.com/…' \
                     --var 'PREMIUM_PRICE_LABEL:$5 / month'
# or in the dashboard: Workers → standby-core → Settings → Variables
```
`PREMIUM_CHECKOUT_URL` must be `https:` (anything malformed/non-HTTPS is served as `null` and the page shows the graceful fallback: redeem a code, or ask in the bot). Until the provider is wired, buyers see that fallback and the redeem box on the Team tab keeps working.

**Manual bKash verification (Pass 21 — the Bangladesh-native way, no provider).** The buyer sends the fee to YOUR bKash number by hand (Send Money), then submits the TrxID + time + amount on `/premium/`; you check the money in your own bKash app and tap ✅ in Telegram. Three non-secret vars turn it on — zero code changes:
```bash
npx wrangler deploy --var 'BKASH_NUMBER:01712345678' \
                     --var 'BKASH_TYPE:personal' \
                     --var 'OPERATOR_CHAT_ID:123456789' \
                     --var 'PREMIUM_PRICE_LABEL:৳500 / month'
# or in the dashboard: Workers → standby-core → Settings → Variables
```
* `BKASH_TYPE`: `personal` (buyer uses **Send Money**) or `agent` (buyer uses **Cash Out**).
* `OPERATOR_CHAT_ID`: your numeric Telegram chat id — where claim cards arrive with ✅ Approve / ❌ Reject buttons. Find yours by messaging [@userinfobot](https://t.me/userinfobot) from the SAME account you run the bot from, then send `/bkash` to your bot to confirm: it lists pending claims (≤5, oldest first) anytime.
* What the card shows: business + user id, TrxID, stated amount vs the expected price line, the buyer's stated date-time (+ their number if given). Verify against your bKash statement — the transaction must exist with that TrxID, matching amount/time. Money landed → ✅; anything off → ❌ (the buyer may fix a typo and re-submit a fresh claim).
* What a ✅ does: the business flips to premium instantly, a pre-redeemed ledger row (`note: bkash:<trx>`) lands in `premium_codes` (the audit trail — the same table codes and provider payments write), and the buyer gets the 🎉 welcome DM. A ❌ tells the buyer to double-check and re-submit; nothing is lost.
* Anti-replay is structural: `trx_id` is UNIQUE in `bkash_claims` — one bKash transaction can ever upgrade once (someone replaying a screenshot gets a 409), one pending claim per buyer, and double taps / Telegram redeliveries land on a conditional UPDATE that can never grant twice.
* When `OPERATOR_CHAT_ID` is unset the flow still accepts claims (the page works, buyers see "pending verification") — set the var later and send `/bkash` to drain the queue.
* D1 table: `bkash_claims` (`trx_id` UNIQUE, `status` pending/approved/rejected, `reviewed_at`).
* The provider webhook (above) and this flow coexist: with only bKash set, `/premium/` shows the bKash card; with only the provider set, the Buy button; with both, bKash is the primary card and the provider button becomes secondary.

**Upgrading / downgrading a plan.** The normal paths are a bKash claim (above), a premium code (above) or the provider webhook (above). For a manual fix: `UPDATE accounts SET plan = 'premium' WHERE user_id = 'sb-…'` (run via `npx wrangler d1 execute standby-db --remote --command "…"`). Effects: premium lifts the one-Telegram-one-business rule, enables team answering (existing `team_members` rows take effect immediately), unlocks media (photo/voice/PDF/video both directions) and removes the 100/day message limit. Downgrading pauses team features on the next message — no cleanup required, members stay listed for when the plan returns; **already-stored media stays viewable** (`/api/media/:id` has no plan check), only NEW sends pause, and text chat keeps working within the Free limit.

**Message quotas — the plan tiers (Pass 22).** Free = 100 visitor messages/day/business; Premium = no visible limit (fair-use cap 2,000/day, enforced identically). Owner replies never count. The limit notices (80% warning, limit-reached) go to the owner chat, once per site per UTC day, deduped by the `quota_notices` table (`(site_id, day, kind)` PK — `INSERT OR IGNORE` + `changes` is the send gate; never KV). The cron prune clears rows older than 8 days. An operator override for a specific business: `INSERT INTO owner_quotas (telegram_user_id, messages_per_day) VALUES (<tg id>, 50)` — a row whose value differs from the 0003 schema default (1000) wins over the plan-derived limit; the value 1000 means "no override". The handler no longer upserts `owner_quotas` on the message path (that INSERT OR IGNORE is gone with the old `ownerQuotaFor`).

**The demo site must show the full product.** `/demo/` runs on a wizard site (no `accounts` row) — by the plan rules that resolves to **free**, which would hide the 📎/🎙 buttons and block media. One operator step keeps the live demo showing the whole product: give the demo site a premium account row (any user id you keep for yourself):
```bash
npx wrangler d1 execute standby-db --remote --command "INSERT INTO accounts (id, user_id, business_name, password_hash, plan, site_id, created_at) VALUES (lower(hex(randomblob(16))), 'sb-demo0000', 'Demo — Bengal Coffee', 'pbkdf2$demo', 'premium', (SELECT id FROM sites WHERE domain LIKE '%standby.im')  -- matches the apex or the legacy try. alias, datetime('now'))"
```
(The `password_hash` is inert — nobody can log in with it via the Mini App without the real format; the row exists solely so `planForSite` resolves the site to premium. Adjust the `domain`/site lookup to however your demo site is keyed. A real registered business would work too — any account row bound to that site.)

**Team tables.** `team_members` (one row per member, UNIQUE per site+Telegram user), `team_invites` (one live invite per site — PK), `message_anchors` (member reply anchors, keyed `chat_message_id × member_chat_id`), `pending_notifications.member_chat_id` (member copies in the outbox), `chat_messages.via_member` (who answered, owner replies only).

**Member Mini App sessions.** The initData login (`POST /api/mini/initdata`) validates Telegram's WebApp HMAC — the key is derived from the shared bot token (`secret_key = HMAC-SHA256("WebAppData", token)`), so there is no new secret to manage, and auth_date must be within 24 h. It issues a member cookie `m.<tg_user>.<site>.<until>` signed in a SEPARATE HMAC domain (`member:` vs `admin:`), so signatures can't be replayed across roles. The site id inside the signed cookie IS the member's scope — a member naming any other site gets 404 everywhere.

**`GET /api/health` returns `{"ok":true,"db":false}`.**
D1 is unreachable or migrations didn't apply. Run `npx wrangler d1 migrations apply standby-db --remote` and re-check. If D1 is fine, the Worker's `DB` binding in `wrangler.jsonc` has the wrong `database_id`.

**Webhook returns 403 to Telegram.**
The per-site `webhook_secret` no longer matches. Causes: token regenerated elsewhere, or `setWebhook` called by another tool (some bot managers do this). Fix: dashboard → site → **Reset connection** (rotates the secret, re-registers with `drop_pending_updates: true`).

**Verify with:**
```bash
curl -s https://api.telegram.org/bot<TOKEN>/getWebhookInfo
# expect: url=https://standby.im/api/telegram-webhook/<site_key>,
#         last_error_message absent
```

**Messages stuck in `pending_notifications`.**
The cron drain runs every minute. Check rows: `attempts < 12` means it is still retrying (exponential backoff); `last_error` tells you why (usually `site unclaimed` or a Telegram 4xx). `attempts ≥ 12` rows are parked — the message is durable in `chat_messages`; deliver or clear manually.

**Deploy made old messages replay.**
It can't — every `setWebhook` (including deploy-time registration) passes `drop_pending_updates: true`, and the D1 seen-set (`processed_updates`, 7-day retention) deduplicates redeliveries anyway.

**Error 1027 (Workers daily request cap).**
Free tier hit its 100k/day. This is global to the account, not per-worker. Wait for 00:00 UTC reset, or move to paid. The widget's poll is activity-adaptive specifically to make this unlikely at small scale.

**D1: “near limit: rows written.”**
100k rows written/day cap; index maintenance counts as rows too. At the design load (~10k messages/day) this fits. If you're over, check for runaway bots (the honeypot drops most), and remember dashboard CSV exports read — not write — so they don't touch this budget.

**Visitor session lost after a redeploy.**
Sessions live in a signed cookie (30 days), not memory. A redeploy cannot lose them. If sessions reset, check that `MASTER_SECRET` didn't change — cookie signatures and sealed bot tokens are both derived from it. **Rotating `MASTER_SECRET` invalidates all sessions and requires re-adding every site's bot token.**

**WebSocket connects then drops to polling.**
Normal: 2 failed upgrades per page load → permanent poll fallback for that view. Persistent WS failure usually means a proxy stripped the `Upgrade` header; the poll keeps chat working either way.

**Nothing in logs.**
Each request logs one JSON line `{route, site_id, ms, status}`. Use `npx wrangler tail standby` (or the dashboard → Logs). Messages, tokens, and IPs are never logged.
