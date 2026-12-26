# Standby — HTTP API Reference

Base URL: your deployment origin (e.g. `https://standby.im`; the `try.` subdomain is a permanent alias of the same Worker).
All bodies are JSON; every response carries `ok: true` or
`ok: false, error: { code, message }` (+ `retryAfterMs` when rate-limited).
No API keys exist by design — visitors are identified by a signed session
(see below) and owners by a signed session cookie.

### Visitor session identity (Pass 24)

The widget runs in an iframe on the CUSTOMER's site — a third-party context
where Safari (ITP) blocks and Firefox (Total Cookie Protection) partitions
cookies. Sessions therefore ride TWO carriers verified with the same HMAC
construction (`MASTER_SECRET`, site-bound, 30-day expiry):

1. **Cookie** `standby_session` — `HttpOnly; Secure; SameSite=None;
   Partitioned; Path=/api/` (CHIPS). Works on Chrome/Edge per top-level site.
2. **Signed token** `<sessionId>.<exp-epoch-seconds>.<sig32-hex>` — returned
   in JSON by bootstrap and `POST /api/chat` (whenever a session is created,
   used or provisioned) and carried on every visitor endpoint via the
   **`X-Standby-Session`** request header. The WebSocket cannot set headers,
   so it takes the token as the **`st=`** query parameter.

Resolution order everywhere: cookie → header → (`st=` on /api/ws only).
Rules: a token is bound to ONE site (useless on site B), tamper-evident and
expiring (expired → treated as no session, never a 500). A **raw unsigned
`session_id`** is accepted only at TRUE BIRTH — no session row with that id
may exist (an old cached widget's first send). A raw id for an EXISTING
session is silently treated as a fresh session (no error, no oracle).
Bootstrap provisions a fresh (not-yet-born) `session_id` + token in the JSON
when no valid session is presented — that is what lets a first-time visitor
send at all; the rows are created lazily by the first `POST /api/chat`.

## Hosted-service accounts

### `POST /api/register`
Create a business account + its site. Body: `{business_name, logo?, email?, phone?, password}` — logo is a data URL (≤96 KB, client resizes). Rate-limited 3/hour/IP.
```json
{ "ok": true, "user_id": "sb-k7m2xq9vz", "site_id": "…", "site_key": "…",
  "snippet": "<script>window.STANDBY=…</script>…", "next_step": "Send sb-… to @standbyimbot" }
```

### `GET /api/logo/:userId`
The business logo image (public; Telegram sendPhoto and the widget both use it). `404` when the account has none.

### `POST /api/mini/login`
Mini App sign-in: `{user_id, password}` (PBKDF2-verified, 5/10min/IP). Issues the same signed `standby_admin` cookie as the magic link — every `/admin/api/*` endpoint then works unchanged. Requires the account to be Telegram-bound (send the user ID to the bot first).
```json
{ "ok": true, "role": "owner", "site_id": "…", "business_name": "Rahim Store", "user_id": "sb-…", "plan": "free" }
```

### `POST /api/mini/initdata`
Telegram Mini App sign-in: `{init_data: Telegram.WebApp.initData}`. The server
validates the WebApp HMAC (`secret_key = HMAC-SHA256("WebAppData", bot token)`,
auth_date within 24 h — no new secret exists; the shared bot token IS the
key). Resolution: a bound account owner **or** a legacy site owner → **owner
session**; a live premium team member → **member session** (answer-only,
pinned to the one site inside the signed cookie — see *Member sessions*
below); anyone else → `403` with the next step. `401` = bad signature/stale
data. Rate-limited 30/10 min/IP (one request per Mini App launch).
```json
{ "ok": true, "role": "member", "site_id": "…", "business_name": "Rahim Store", "member_name": "karim" }
```

### `POST /api/password/reset/request`
Self-serve password reset (`{user_id}`). The platform's only channel is
Telegram, so the code is sent to the account's **bound** chat — no email
provider, no new secret. The response is identical whether the ID exists, is
unbound, or Telegram is unreachable (no account-existence oracle). A new
request replaces the previous code: one live code per user, 15-minute TTL.
Rate-limited 5/10 min/IP.
```json
{ "ok": true, "sent": true }
```

### `POST /api/password/reset/confirm`
`{user_id, code, password}` — the 6-digit code from Telegram plus a new
password (8–200 chars). On success the password changes, the row is consumed,
and the owner is **signed in** (the same signed cookie as the password login).
Wrong or expired code: one generic error and `attempts` increments — the fifth
wrong entry deletes the code, so guessing stops being useful. Rate-limited
10/10 min/IP.
```json
{ "ok": true, "role": "owner", "site_id": "…", "business_name": "Rahim Store", "user_id": "sb-…", "plan": "free" }
```

### `GET /api/premium/checkout`
Public, sessionless config read that powers the **Buy** button (Pass 11) and the **manual bKash** flow (Pass 21): the `/premium/` page and the Mini App Team tab fetch it on load. Returns the operator's provider checkout link, price line and bKash receiving config — all come from optional non-secret Worker vars (`PREMIUM_CHECKOUT_URL`, `PREMIUM_PRICE_LABEL`, `BKASH_NUMBER`, `BKASH_TYPE`), so wiring either payment path needs zero code changes. A malformed or non-HTTPS `PREMIUM_CHECKOUT_URL` is served as `null` (the page then shows the other path / fallback) — a checkout link can never open a scheme like `javascript:`. No DB reads, no rate limit, no secrets.
```json
{ "ok": true, "url": "https://buy.stripe.com/…", "price": "৳500 / month", "bkash": { "number": "01712345678", "type": "personal" } }
```
Unset (either half is independently optional):
```json
{ "ok": true, "url": null, "price": null, "bkash": null }
```

### `POST /api/payments/webhook`
Provider-agnostic purchase confirmation (auto-premium). Header `X-Payment-Secret` must match the `PAYMENT_WEBHOOK_SECRET` Worker secret (constant-time check). Body `{event_id, user_id, note?}`: `event_id` is the provider's event/charge id **and the idempotency key**; `user_id` names the registered business the purchase upgrades. Effects: the account flips to `premium`, one ledger row lands in `payment_events`, a **pre-redeemed** code row lands in `premium_codes` (note `payment:<event_id>` — it can never be re-redeemed), and the owner gets a best-effort Telegram DM. Unknown `user_id` → `404` (the provider retries and surfaces the mapping misconfiguration). Responses: `{plan:'premium'}` | `{duplicate:true}` (provider retry) | `{already:true}` (second payment for an already-premium business — recorded, not re-applied). Any provider (Stripe/Paddle/Telegram Payments) can be wired by pointing its webhook here; only the checkout page at the provider remains. Rate limits: none — the secret is the gate, same trust level as `SHARED_WEBHOOK_SECRET`.

### `POST /api/premium/bkash-claim`
Manual bKash verification (Pass 21) — the Bangladesh-native way to buy premium, no payment provider. The buyer sends the fee to the operator's bKash number by hand, then submits the transaction id and time: body `{user_id, trx_id, amount?, sender?, sent_at}`. Validation: `user_id` must be a registered business (`404` otherwise); `trx_id` is normalized to UPPERCASE and must be 8–12 letters/digits (the bKash confirmation SMS format); `amount` optional digits; `sender` optional BD mobile; `sent_at` is the local date-time from the confirmation (`2026-12-26T14:32`), must be within the last 7 days. The row lands `pending` in `bkash_claims` — **`trx_id` is UNIQUE: one bKash transaction can ever upgrade one business once** (a replayed screenshot → `409`), and one live pending claim per user (`400`). If `OPERATOR_CHAT_ID` is set, the operator's Telegram gets a claim card with ✅/❌ buttons; `/bkash` to the bot re-lists pending claims anytime. Approving grants premium through the same audit path (pre-redeemed `premium_codes` row, note `bkash:<trx_id>`, welcome DM). Rate limit: 5/hour per IP.
```json
{ "ok": true, "claim_id": "…", "status": "pending" }
```

### `GET /api/premium/bkash-status?user_id=sb-…`
Latest claim for the business — the `/premium/` page shows “under review / approved / declined” on load. Returns `{status:null}` when the buyer never claimed. Rate limit: 30/10 min per IP.
```json
{ "ok": true, "status": "pending", "trx_id": "9H2K5F7Q2M", "created_at": "…", "reviewed_at": null }
```

## Visitor API (used by the widget)

### `GET /api/chat/bootstrap?site_key=KEY`
Config + history for the panel. Accepts the session cookie or the
`X-Standby-Session` token. With no valid session it PROVISIONS one in the
response (cookie + JSON `session_id` + `session_token`) — the session row is
created lazily on first send; with a valid session it restores history and
re-issues the token (sliding 30-day expiry).
```json
{ "ok": true, "greeting": "Hi!", "color": "#1B7CF7", "position": "bottom-right",
  "offline": false,
  "capabilities": { "photo": true, "voice": false, "file": false, "video": false, "media": false, "photoMaxBytes": 1000000 },
  "hide_branding": false,
  "session_id": "…", "session_token": "…", "visitor_name": null, "history": [] }
```
`capabilities` is per-kind since Pass 23: `photo` is true on EVERY plan;
`voice`/`file`/`video` are premium-only. `media` is the Pass 22 legacy bit
— it means "any non-photo kind allowed", so a Pass 22 widget cached in a
visitor's page keeps behaving (photo:false ⇒ old widgets simply show no
media buttons on Free). `photoMaxBytes` is the widget's client-side
compression target (1 MB Free, 2 MB Premium). `hide_branding` removes the
"Supported by" footer (premium-only, enforced at the config write). Nothing
about limits or plans ever appears visitor-facing — capability bits only.

### `POST /api/chat`
Send a visitor message. Idempotent by `client_message_id`; optional `name`/`email`/`phone` lead details are stored on the visitor row (same id → same row, no duplicate).
```json
{ "site_key": "KEY", "session_id": "…", "client_message_id": "uuid",
  "name": "optional", "text": "hello", "page_url": "https://…" }
```
- `website` is a **honeypot** — any value → `{ok:true, delivered:false, silent:true}`, nothing stored.
- A `media_id` whose kind is **not allowed on the plan** (voice/file/video on free) → `403` `error.code = "feature_unavailable"` (generic on purpose — the visitor is the business's customer, not our buyer). Photos are allowed on every plan (Pass 23). Same gate as the upload below.
- Visitor context (country + device) is captured from the request itself (Cloudflare's `cf.country` + the UA) and shown in the dashboard/Mini App — part of the message card line, never a lookup service.
- Success: `{ "ok": true, "message_id": "…", "created_at": "…", "delivered": true, "session_id": "…", "session_token": "…" }`
  (`delivered:false` = notification queued in the outbox, still durable).
  The token is the cross-site carrier (Pass 24) — the widget stores it and
  sends it as `X-Standby-Session`; a raw `session_id` in the body is accepted
  only at true birth (see *Visitor session identity*).
- Daily visitor-message limit exhausted (Pass 22: free 100/day, premium
  fair-use 2,000/day, operator override via `owner_quotas`): `200` with
  `soft_fail: true` — stored + flagged `quota_skipped`, never lost, never
  notified; the owner gets one Telegram notice per site per UTC day. Photos
  count as one visitor message each (Pass 23).
- Rate limits → `429`, `error.code = "rate_limited"`, plus `retryAfterMs`.

### `POST /api/chat/rate`
Visitor chat rating (Pass 23, free on every plan): `{ "site_key": "KEY",
"rating": 1 | -1 }` with the signed session cookie. One row per session
(`INSERT OR REPLACE` — the visitor may re-rate). The aggregate (average +
count) feeds the dashboard report.

### `POST /api/chat/media?site_key=KEY&kind=photo|voice|file|video`
Upload raw media bytes with the signed session cookie. **Per-kind plan gate
(Pass 23)**: `photo` works on every plan; `voice`/`file`/`video` on a free
site get `403 {"error":{"code":"feature_unavailable"}}` BEFORE any write.
Bytes land in **R2** (private bucket, `site/<site_id>/<yyyy>/<mm>/<id>`, no
plan in the key) with a `media_assets` D1 ledger row + the per-site byte
counter — zero KV writes (Pass 23).

Caps per kind: photo **≤2 MB premium / ≤1 MB free** (`413`
`payload_too_large` on a free overflow — generic wording), voice/file ≤2 MB,
**video ≤8 MB**. Free photos also have a daily guard: **20 photos per site
per UTC day** (counted with one D1 query over the ledger rows, never a
counter write) — over the cap the visitor gets a generic `429` ("describe it
in text") and the owner gets ONE notice per day (`quota_notices`
`photo_limit`).

The `kind` decides the magic-byte sniff — kind and bytes
must match or it's a `400`:
- `photo` (default — back-compat for cached Pass 17 widgets): JPEG / PNG / WebP. The widget pre-resizes to ≤1280px JPEG; `w`/`h` params are layout hints.
- `voice`: OggS (Firefox's OGG/Opus, every Telegram voice note), EBML/WebM (Chrome, Edge, Android), MP3, WAV, M4A/ftyp (Safari). `dur` = recorded seconds (player hint).
- `file`: `%PDF-` only — the one document kind. `name` = display name (sanitized, ≤80 chars, rendered in the file card and the Telegram caption).
- `video` (Pass 22): MP4/MOV (`ftyp` box with a video major brand — `isom`/`mp41`/`mp42`/`iso2`/`avc1`/`qt  `…) or WebM (EBML containing a `V_VP8`/`V_VP9`/`V_AV1`… video track). An audio-only `ftyp` (M4A) or audio-only WebM claimed as video is rejected — cross-kind, by bytes. Telegram's `sendVideo` carries it to the owner; the widget renders `<video controls playsinline>`.
```json
{ "ok": true, "media_id": "32-hex", "kind": "video", "w": 0, "h": 0, "name": null, "dur": 9 }
```
Rate limits: media-specific windows in the same DOs (10/min + 30/day per session, 30/min per IP).

### `GET /api/media/:id`
Capability-URL serve (unguessable 32-hex id): immutable + edge-cached,
`nosniff`, sandbox CSP, content-type from the stored sniff; PDFs serve
`inline`; **Range requests → `206`** (video/audio seeking). The
`media_assets` D1 row is the gate (Pass 23): a pruned row → `404` even if
the R2 object lingers; legacy Pass 17–22 KV media (no row) still serves
until its 90-day TTL. Retention follows the plan: 15/7 days Free, 365 days
Premium, enforced by the cron pruner (a once-per-7-days owner warning fires
before anything is deleted).

### `GET /api/chat/poll?site_key=KEY&after=ISO`
Messages for the signed session after a cursor (max 25). The signed session
comes from the cookie or the `X-Standby-Session` header (Pass 24) — this is
the no-cookie safety net, so the header is what makes it work cross-site.
The widget calls this adaptively (5 s → 40 s backoff, paused while hidden) —
it is not a fixed schedule, on purpose (request budget).

### `GET /api/ws?site_key=KEY&st=<signed-token>`
WebSocket upgrade → the session's `SessionRoom` Durable Object. The signed
token rides `st=` (browsers cannot set headers on upgrades, Pass 24); the
cookie is honored for same-site embeds. A raw `session_id` is no longer
accepted — it would be a bearer credential sitting in a URL. Events push
owner replies and status ticks; reconnect replays missed events exactly-once.
After two failed upgrades the widget falls back to poll for that page load.

## Webhooks (Telegram → Standby)

### `POST /api/telegram-shared-webhook`
The deployment bot's single webhook. Header
`X-Telegram-Bot-Api-Secret-Token: <SHARED_WEBHOOK_SECRET>`; tenant scope is
the chat id itself. `/start <site_key>` claims a site; replies route by the
anchor they're sent under.

### `POST /api/telegram-webhook/<site_key>`
Per-site webhook for bring-your-own-bot sites. Same secret-token scheme,
per-site secret. Both webhooks **always return 200** to Telegram (dedupe and
backoff are handled internally).

## Owner API (dashboard SPA)

Cookie-authenticated (`standby_admin`, HMAC-signed, 7 days); every
site-scoped call verifies ownership server-side — another owner's id
returns 404, not 403 (no existence leaks).

**Two session roles** (Pass 6). An **owner** session (magic link, Mini App
password, or initData) runs the whole table. A **member** session (initData
for a premium team member) is answer-only:

| Member sessions | Owner sessions |
|---|---|
| `GET /admin/api/session` · `POST /admin/api/logout` | everything on the left, plus: |
| `GET /admin/api/sessions` · `GET /admin/api/sessions/:id/messages` | `POST /admin/api/sites` · `GET /admin/api/sites` |
| `POST /admin/api/sessions/:id/reply` (attributed `via_member`) | `verify-webhook` · `config` · `toggle` · `reset-connection` · `DELETE sites/:id` |
| `GET /admin/api/customers` · `GET /admin/api/customers/:id/sessions` | `GET /admin/api/wizard/status` · `GET /admin/api/customers.csv` |
| `GET /admin/api/report` | team management (invite create/revoke, member remove) |
| `GET /admin/api/team` (roster; the live invite is hidden) | outbox visibility + replay/dismiss (`/admin/api/outbox*`) |
| `POST /admin/api/switch` `{site_id}` | workspace switching (own business ↔ joined premium teams) |
| | `POST /admin/api/password` (change the browser password) |
| | `POST /admin/api/redeem` (premium upgrade code) |

A member naming any site other than their own gets 404 everywhere. Membership
and premium plan are re-verified from D1 on **every** call — removal or a
downgrade pauses the member instantly, and `GET /admin/api/session` then
reports `signed_in: false` (the Mini App shows the gate again).

| Route | Purpose |
|---|---|
| `POST /admin/api/login` `{handle}` | sends magic link (3/10 min per network) |
| `POST /api/mini/login` `{user_id, password}` | Mini App password sign-in → owner session |
| `POST /api/mini/initdata` `{init_data}` | Telegram-signed Mini App login → owner or member session |
| `GET /admin/api/report?site_id=&days=14` | daily rollup + live totals (chats, messages, replies, customers, today) + Pass 22 usage fields: `plan`, `daily_limit` (null on premium → "Unlimited"), `daily_reset: "00:00 UTC"` — `totals.messages_today` counts VISITOR messages only (it feeds the usage meter; owner replies never count). Pass 23 adds: `retention_days` / `photo_retention_days` (grace-aware — "History kept: 15 days (photos 7 days)"), `monthly_report` + `report_enabled` + `report_now_at`, `storage_bytes` (this site's media bytes), `rating_avg` + `rating_count` |
| `POST /admin/api/settings/report?site_id=` `{enabled}` | the "Monthly report in Telegram" toggle (owner-only). ON requires premium (`403 feature_unavailable` otherwise); OFF is always allowed |
| `POST /admin/api/report/send-now?site_id=` | "Send last month's report now" (owner-only, premium-only, once per 24 h → `429` with the retry time). Resets/re-queues the `report_jobs` row for the previous month — the same pipeline as the monthly run |
| `GET /admin/auth?token=…` | consumes link, sets cookie, redirects |
| `GET /admin/api/session` / `POST /admin/api/logout` | who am I (role, site scope) / sign out |
| `POST /admin/api/sites` `{domain, token?}` | create site (empty token = shared bot) |
| `POST /admin/api/sites/:id/verify-webhook` | register per-site webhook + mint start link |
| `GET /admin/api/wizard/:id/status` | claim polling for the wizard |
| `GET /admin/api/sites` | list sites (redacted token previews only) |
| `PATCH /admin/api/sites/:id/config` | greeting/color/position/offline/domain/active — Pass 23: `hide_branding` (boolean) is accepted only for premium sites; a free config write can never remove the footer |
| `PATCH /admin/api/sites/:id/toggle` | pause / resume |
| `POST /admin/api/sites/:id/reset-connection` | rotate webhook secret + re-register |
| `DELETE /admin/api/sites/:id` | remove webhook, cascade all data |
| `GET /admin/api/customers` | search + paginate visitors (now including email/phone from the lead form) |
| `GET /admin/api/customers.csv` | full export incl. email/phone (server-paged at 2,000 rows) |
| `GET /admin/api/customers/:id/sessions` | a visitor's sessions |
| `GET /admin/api/sessions` | all sessions for a site |
| `GET /admin/api/sessions/:id/messages` | transcript (member replies carry `via_member`) |
| `POST /admin/api/sessions/:id/reply` | dashboard reply (same fan-out as Telegram; member sessions set `via_member`) |
| `GET /admin/api/team?site_id=` | team: plan, owner, members, live invite (premium; invite hidden from members) |
| `POST /admin/api/team/invite?site_id=` | issue/replaces the invite code (`tm-…`, 24 h, single use; 403 on free plan or when the team is full at owner + 9) |
| `DELETE /admin/api/team/invite?site_id=` | revoke the live invite |
| `DELETE /admin/api/team/:memberId?site_id=` | remove a member (fan-out + reply routing stop instantly) |
| `GET /admin/api/outbox?site_id=` | undelivered notifications: per-row reason, attempts, parked flag, target + counts (owner-only; ≤50 rows, oldest first) |
| `POST /admin/api/outbox/:id/replay?site_id=` | one-click replay — one delivery attempt NOW through the same engine the cron drain uses |
| `POST /admin/api/outbox/:id/dismiss?site_id=` | drop a notification that can never deliver; the chat message stays in history |
| `POST /admin/api/switch` `{site_id: string\|null}` | switch to another workspace of the same Telegram account — own business (owner session) or a live premium team (member session); target re-verified from D1 at switch time |
| `GET /admin/api/session` | now also returns `workspaces` — the businesses this account can operate (own + premium teams), own first. Owner sessions also carry `user_id` (Pass 11) so the Mini App can build the `/premium/?user=…` checkout link |
| `POST /admin/api/password` `{site_id, current_password, new_password}` | change the Mini App password — current password required, outstanding reset codes dropped |
| `POST /admin/api/redeem` `{site_id, code}` | premium upgrade with an operator-minted `pm-…` code; one code = one business, once (owner-only) |

## Outbox visibility & one-click replay

The reliability state machine made visible: a notification Telegram keeps
rejecting is retried with exponential backoff for ~24 h (12 attempts), then
**parked** — never silently dropped. Parked rows surface on the Mini App's
**Home** tab as a warning card (`N notifications not delivered`) with each
row's reason (`Forbidden: bot was blocked`, `site unclaimed`, …), the
visitor, the snippet, and the delivery target (owner or team member).

- **Replay** runs one delivery attempt immediately through the exact code
  the cron drain uses — member copies re-verify membership and plan,
  unclaimed sites keep their 5-minute cadence, and a failure leaves the row
  on its backoff schedule with the fresh reason. Delivered → the row
  clears and the reply anchor is stored.
- **Dismiss** is the owner's explicit decision to stop retrying a row that
  can never deliver (bot blocked, visitor gone). The visitor's message stays
  in the transcript — only the notification retry stops.

Owner-only (delivery health is a management surface, like team invites);
member sessions get 403. Zero steady-state cost: the list query runs only
while the Mini App is open, and healthy sites render no card at all.

## Workspace switching (Pass 8)

One Telegram account can run its own business AND answer the premium teams
it joined. Ownership still beats membership as the **default** (initData
resolves to the owner session), but the Mini App header gains a ⇅ switcher
when `GET /admin/api/session` reports more than one workspace:

- `POST /admin/api/switch {site_id}` — the picker sends the chosen
  workspace's site id (or `null` for "my own business"). Identity comes from
  the signed session cookie (either role); the TARGET role is re-verified
  from D1 — account ownership for the owner session, live premium membership
  for the member session (`m.` cookie pinned to that site).
- A removed member or a downgraded team cannot be switched into (403), and
  an unrelated site id gets the same 403 as a removed membership — no
  existence oracle. Switching grants nothing Telegram itself wouldn't grant
  via initData; the cookie HMAC domains are unchanged.
- The response mirrors the session shape (role, site_id, business_name,
  member_name, workspaces) so the client enters the new workspace directly.

## Typing presence (Pass 20)

### `POST /admin/api/typing`
The Mini App calls this while an owner or team member types a reply
(throttled client-side to 1 req / 1.5 s). Broadcasts an ephemeral
`{type:"typing"}` frame to that session's live widget sockets — the visitor
sees the three-dot indicator while the answer is being composed, and while
an owner's voice/photo/PDF reply is being downloaded from Telegram (a
genuine in-flight signal). Body: `{site_id, session_id}` (session must
belong to that site — 404 otherwise, same as every admin route). The rate
window (30/min per session in the SessionRoom DO) throttles to
`{typing:false, throttled:true}`, never an error: presence is best-effort.
Zero D1 writes — typing never lands in the event log or any table; a
reconnect catches up on messages, never on typing. Telegram's Bot API never
tells bots when a user starts typing, so the Mini App keystrokes and the
media-download window are the only honest typing signals there can be.

## Operational

- `GET /api/health` → `{ "ok": true, "db": true, "ts": "…" }` — point any
  uptime monitor here.
- Cron `*/1 * * * *`: outbox drain, stats rollup, 7-day dedupe prune.

## Team answering (premium)

One business, multiple operators. The owner issues an invite code from the
Mini App's **Team** tab (`tm-…`, unguessable, single use, 24 h TTL — one live
invite per site; a new invite replaces the old). The colleague sends the code
to the shared bot (bare message or `/start tm-…`) and is bound atomically
(`team_members` + identity capture + invite consumed). From then on every
visitor notification is fanned out to the owner AND each member, each with
their own reply anchor (`message_anchors`, keyed by member chat — a member
can only resolve anchors delivered to their own chat, so cross-tenant and
cross-member misrouting is structurally impossible). Replies land as
`role='owner'` with `via_member` recording who answered (visible in
transcripts, never sent to visitors). Free plan: one owner chat per bot.
Removal or a plan downgrade takes effect immediately — fan-out and reply
routing re-verify membership and plan on every message.

**Members open the Mini App too (Pass 6).** The join welcome installs the
dashboard as the chat's ☰ menu button; when a member opens it, the initData
login validates Telegram's signature and issues the answer-only member
session — chats, customers, report, roster (read-only), and replies with
`via_member` attribution. Members never see the live invite code, settings,
or other sites. A Telegram account that owns its own business keeps getting
its own dashboard (ownership beats membership; they still answer the team
from Telegram).

## Premium plan (self-serve codes)

Premium lifts the one-Telegram-one-business rule and enables team answering. It
can be activated three ways, all landing in the same `premium_codes` audit trail:

* **Manual bKash (Pass 21, primary for Bangladesh)** — the buyer sends money to
  the operator's bKash number and submits the TrxID + time at `/premium/`; the
  operator verifies against their own bKash statement and taps ✅ in Telegram.
* **Prepaid code** — the operator mints codes with
  `node scripts/mint-premium.mjs <count> --remote` (unguessable `pm-…`, same
  alphabet as user ids) and the owner redeems one in the Mini App's **Team** tab
  — `POST /admin/api/redeem {site_id, code}`. Owner-only; the code is consumed
  once and recorded against the business (`premium_codes.redeemed_by`), and
  racing businesses on one code can only produce one winner. Revoking a code:
  set `revoked_at` on its row before it is redeemed.
* **Payment-provider webhook (Pass 10, optional)** — a provider confirms the
  purchase and the plan flips automatically, no human in the loop.

## Rate limits (enforced in Durable Objects, never KV)

| Scope | Limit |
|---|---|
| per session | 10 messages/minute, 100/hour, 1000/day |
| per session birth | 3 messages in the first 30 s |
| per IP (hashed, per site) | 30 messages/minute |
| login attempts | 3 per 10 min per network |
| Mini App password login | 5 per 10 min per IP |
| Mini App initData login | 30 per 10 min per IP |
| password reset request | 5 per 10 min per IP (one live code per account, 15 min TTL, 5 wrong entries kill it) |
| password reset confirm | 10 per 10 min per IP |
| change password | 5 per 10 min per IP |
| message length | 2,000 chars client cap, 3,500 server cap |
| bKash claim submit | 5 per hour per IP (one pending claim per user) |
| bKash status check | 30 per 10 min per IP |
| owner quota | 3 sites, 1,000 visitor messages/day (soft) |
