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

## Pass 3 — launch-readiness: measured load test, docs completion, launch runbook (2026-12-25)

- ✅ **P5 gate #6 closed — the load test exists and measures**: `tests/load.test.ts` (L1–L6). Real handlers, real D1, data-driven index audit via `PRAGMA index_list/index_info` (D1 bills index maintenance as rows written). **Measured: 9 rows_written per visitor message (send ok), 10 on the outbox-retry path, 16 first-message-of-session, 10 per owner reply, 19 per full round-trip → ~5,300 round-trips/day or ~11,100 visitor messages/day at D1's 100k rows_written cap.** README, landing, and FAQ now quote the measured number (P6's rule: quote the load test, not the model). Budget assertions fail the suite if anyone adds an index/write to the hot path without re-measuring.
- ✅ Write-path diet found BY the load test: `chat_msg_site_anchor` duplicated the UNIQUE `chat_msg_anchor`'s columns — dropped (one row cheaper per chat write). Migration `0006_write_diet.sql` also adds `sites(owner_chat_id)`: the shared-bot router was **table-scanning `chat_messages` on every owner reply** and scanning `sites` on every shared update (verified via EXPLAIN QUERY PLAN; now `SEARCH m USING INDEX chat_msg_anchor` + `SEARCH sites USING INDEX sites_owner_chat`, asserted in L4).
- ✅ Cron stats rollup: no-op guard on the upsert — unchanged ticks write zero rows (were burning ~2,880 rows/day/site at 1,440 ticks/day; L5 asserts `meta.changes === 0`).
- ✅ P6 docs completion: `docs/getting-started.md` (owner quickstart), `docs/self-hosting.md` (8-step clone → first message + leave-the-free-tier table with exact numbers), `docs/customizing.md`, `docs/telegram-best-practices.md`, `docs/api.md` (visitor API, webhooks, owner API, limits). Troubleshooting extended to the full 12-mode list (+CSP iframe, stale preview, CSV paging, reconnect chip, Telegram 429 pacing, migrating off with data export). App README: configuration reference (every wrangler.jsonc key + dashboard setting), 8-question FAQ, docs tree. Landing: subhead cut to 17 words, 2 social-proof slots as literal `[REPLACE WITH REAL QUOTE]`, measured capacity replaces the ~10k planning guess.
- ✅ P7 — the actual launch prompt (the worklog's "P7 — Deploy" was deployment, not the launch plan): `docs/launch-runbook.md` — paste-ready channel assets (PH listing + maker comment + 5 screenshot captions; 3 HN titles + technical first comment; 3 Reddit subs with 200-word bodies; 5 Telegram group archetypes + 120-word permission DM; GitHub topics/preview/3 seeded Discussions), Mon–Sun timeline at 13.5 h ≤ 14 h with per-day success signals, metrics dashboard where every funnel step and all 4 tripwires name their exact D1 query, and the 5-message first-user support script with the every-conversation-is-a-docs-PR rule.
- ✅ **Result: 37/37 tests green** (31 + 6 load tests), typecheck clean, deployed, live smoke green.

## Pass 4 — hosted multi-tenant service: register → user ID → bot auth → Mini App (2026-12-25)

Product direction: every owner registers on the site, gets a user ID, authenticates inside the shared bot, and manages everything from a Telegram Mini App. The shared bot (@standbyimbot) is the single front door for all businesses.

- ✅ Migration `0007_accounts.sql`: `accounts` (user_id `sb-…` UNIQUE, business_name, logo data-URL, email/phone, PBKDF2 password_hash, plan free/premium, telegram binding, site FK) + `accounts_tg_user` index; `visitors.email/phone` for the widget lead form. Free-plan rule (1 Telegram ↔ 1 business) enforced in the auth handler, not the schema, so premium can lift it.
- ✅ `POST /api/register` (public, IpGuard 3/hour/IP): business name + logo (data URL ≤96 KB, client-resized) + password → account + shared site + config + user ID issued atomically; snippet returned. Validation for name/password/logo/email/phone (A1, A1b, A11).
- ✅ `GET /api/logo/:userId` serves the stored logo with content-type + cache headers — used by Telegram `sendPhoto` and available to widgets (A2).
- ✅ Bot authentication in the shared webhook: a bare message or `/start <user_id>` binds `accounts.telegram_user_id/chat_id` + `sites.owner_chat_id` + `admin_users` in one atomic batch, then sends the branded welcome — logo photo, caption with the user ID, and the **📊 Open dashboard** `web_app` inline button — and installs the Mini App as the chat's ☰ menu via `setChatMenuButton` (A3). Idempotent re-auth re-sends the welcome.
- ✅ Anti-hijack + plan rules in the same path: a bound user ID can never be re-bound by a second chat (A4); on the free plan one Telegram account cannot bind a second business — premium accounts can (A5, A6). Bare `/start` welcome rewritten to point at `/register/`.
- ✅ Mini App: `POST /api/mini/login` (PBKDF2 verify, 5/10min/IP, generic wrong-id/wrong-password error — no oracle) issues the SAME signed admin session the magic link uses, so every owner-scoped `/admin/api/*` endpoint works unchanged; unbound accounts get a 403 with a clear next step (A7, A7b, A7c, A7d). `public/mini/` — a compact, dark, mobile-first Mini App: password gate, home stats, chat history with transcript + reply (same fan-out path as Telegram replies), customer cards with name/email/phone, and a 14-day report view.
- ✅ `GET /admin/api/report?site_id=&days=`: daily `message_stats` rollup + live totals (chats, messages, replies, customers, today) — owner-scoped, cross-owner 404 (A9).
- ✅ Registration page `public/register/`: business name, logo upload with client-side canvas resize (≤192 px, JPEG q0.85, ≤90 KB), optional email/phone, password + confirm; success view shows the user ID (copy button), bot deep link, and the snippet. Landing hero now points at `/register/` with the new 3-step flow; footer links account/dashboard.
- ✅ Widget lead form: "＋ Contact details (optional)" collapsible name/email/phone above the composer — sent with `/api/chat`, stored on the visitor row at session birth and updated on change; shown in the Mini App transcripts and customer cards (A8).
- ✅ Passwords: PBKDF2-SHA256, 100k iterations, 16-byte salt, constant-time verify (A10). Never logged; hashes never leave the DB.
- ✅ **Result: 52/52 tests green** (37 + 15 account tests), typecheck clean, deployed, live smoke green.

## Pass 5 — team answering (premium): one business, multiple operators (2026-12-25)

Product direction (owner's instruction): free plan keeps one user operating one bot; **premium = multiple users for one business/bot**. This was the Deferred list's "team answering" item — delivered as owner-issued invites + per-member notification fan-out + per-member reply anchors.

- ✅ Migration `0008_team.sql`: `team_members` (UNIQUE site+Telegram user), `team_invites` (one live invite per site — PK; new replaces old), `message_anchors` (WITHOUT ROWID, PK `chat_message_id × member_chat_id` + `anchor_member_lookup`) and `accounts(site_id)` index — without that last one, every fan-out/reply JOIN table-scanned accounts as the platform grows; found while writing the L7 plan assertions. Plus `pending_notifications.member_chat_id` (member outbox copies) and `chat_messages.via_member` (who answered).
- ✅ Invite flow: `POST /admin/api/team/invite` (premium-only, 403 with the upgrade reason on free; refused at the member cap so the owner learns why at creation) → code `tm-xxxxxxxxx` (same lookalike-free alphabet as user ids; possession = authorization), 24 h TTL, single use. Join = `/start tm-…` OR a bare `tm-…` message: validates (unused, unexpired, plan still premium), refuses the owner clicking their own invite, enforces owner + 9 members, then binds member + consumes invite + captures identity in ONE atomic batch.
- ✅ Fan-out: every visitor notification now also goes to each premium member — parallel sends, anchors + failed-copy outbox rows commit in ONE batch. **Free sites pay zero extra writes** (one indexed read that returns empty), so the L1–L6 measured budgets are untouched; the premium-team path is measured by the new L7: **12 rows_written per message per member (send ok), 13 on the outbox path**.
- ✅ R1 for teams: a member's reply resolves ONLY anchors keyed to their own chat (`member_chat_id + telegram_message_id`), so cross-tenant AND cross-member misrouting is structurally impossible. Membership + plan are re-verified at reply time — removal or downgrade pauses the member instantly (silent, no data leak to strangers).
- ✅ Outbox drain handles member copies: idempotent (anchor already present → clear without sending), re-verifies membership+plan (member removed/downgraded while parked → clear, never send), retries with the same backoff otherwise.
- ✅ Team API (owner-scoped, cross-owner 404): `GET /admin/api/team` (plan, owner, members, live invite + deep link), invite create/revoke, member remove.
- ✅ Mini App **Team** tab: member list (Owner badge, Remove), invite create/copy/revoke with expiry, and a premium CTA on the free plan. Transcripts now show `via <member>` on team-answered owner bubbles (never sent to visitors).
- ✅ Tests TM1–TM13 + L7: invite/join/caps/single-use/expiry, fan-out both copies, exact member routing + cross-member invisibility + stranger silence, removal & downgrade pause, owner-clicks-own-invite, owner-scoping, drain reconciliation (anchor-present cleared, live member retried, removed-while-parked cleared), free-invariant intact. **Result: 66/66 green** (52 + 13 team + L7), typecheck clean.
- ✅ Docs: api.md (team endpoints + team section), troubleshooting.md (how to add members, member-stopped-getting-messages, plan upgrade/downgrade, team tables), README (FAQ rewritten — team answering YES with premium; R1 updated for per-recipient anchors; layout/counts).

## Pass 6 — Mini App for team members: Telegram initData login (2026-12-25)

Product direction: the Deferred list named this the natural next pass — Pass 5 members could only answer from Telegram while the Mini App stayed owner-only (password). Now the premium feature is complete: members open the SAME Mini App from their Telegram (☰ menu / join button), auto-signed-in, with an answer-only view.

- ✅ `POST /api/mini/initdata` — validates the Telegram WebApp initData HMAC (`secret_key = HMAC-SHA256("WebAppData", bot_token)`, `hash = HMAC-SHA256(secret_key, data_check_string)`, data_check_string = all fields except `hash`, sorted, `\n`-joined — the shared bot token IS the key, no new secret), constant-time hash compare, auth_date freshness 24 h (±5 min skew), user.id required. Resolution: bound account owner OR legacy site owner → owner session; live premium team member → member session; anyone else → 403 with a next step, revealing nothing. IpGuard 30/10min/IP (one request per app launch — CPU-abuse control; the signature is unforgeable, so there is no oracle).
- ✅ Migration `0009_member_mini.sql`: `team_members(telegram_user_id, site_id)` — the initData member lookup; paid once per member join, never on the message path (L1–L7 budgets untouched).
- ✅ Two session roles in `adminApi`: owner cookie unchanged (`<tgUserId>.<until>`); member cookie `m.<tgUserId>.<siteId>.<until>` signed in a SEPARATE HMAC domain (`member:` vs `admin:`) — cross-role signature replay is impossible (tested). The site id inside the signed cookie IS the member's scope: naming any other site → 404 everywhere, same as cross-owner.
- ✅ Member sessions are answer-only: chats, transcript, reply (attributed `via_member`, exactly like a Telegram member reply), customers, report, and the roster read-only — the live invite is HIDDEN from members (a member leaking it could burn the owner's single-use invite). Sites create/list, verify-webhook, config, toggle, reset, delete, wizard, CSV export, and team management are owner-only (403 `member_forbidden`, naming what members CAN do).
- ✅ Membership + premium plan re-verified from D1 on EVERY admin request — removal or downgrade pauses the member instantly, and `GET /admin/api/session` then reports `signed_in: false` so the Mini App re-gates. Same rule as the Pass 5 Telegram path.
- ✅ Member join welcome now carries the 📊 **Open dashboard** `web_app` button + installs the Mini App as the member's ☰ menu button (same as the owner path).
- ✅ Mini App: on open inside Telegram it posts initData and signs in automatically (no password); in a browser the password gate remains. Member mode: "Team member — answering chats" subtitle, reply placeholder as the member, read-only Team tab. Session restore handles both roles (members never call the owner-only sites list).
- ✅ Tests MI1–MI10 (+MI1b): owner/legacy-owner/member/stranger resolution, member capabilities + invite hidden, all 12 owner endpoints 403, cross-site 404s, tampered-hash/wrong-token/stale/no-user 401s, removal & downgrade pause live cookies, cross-domain cookie forgery rejected, 31st login 429. **Result: 77/77 green** (66 + 11), typecheck clean.
- ✅ Docs: api.md (initData endpoint + the two-role capability table + rate limit), troubleshooting.md (member can't open dashboard, member-session internals, plan-change notes), README (hosted flow step 3, rules, FAQ, tree).

## Pass 7 — outbox visibility & one-click replay (2026-12-25)

The Deferred list named this; the blueprint's §Reliability state machine had promised it all along (`parked → delivered: dashboard one-click replay`, "counted on a dashboard card, reason shown — 403 block? token revoked?"). Until now the parked rows were only inspectable via D1. Delivered as the deferred item #1.

- ✅ Refactor: `attemptPendingRow(env, row)` extracted from the cron drain loop (exported from `scheduled.ts`) — ONE delivery engine shared by the `*/1 * * * *` drain and the new replay endpoint, so a manual replay can never diverge from what the cron would have done: member copies re-verify membership+plan, unclaimed sites keep their 5-min cadence with the 24 h park, failures keep the exact backoff schedule. Drain semantics unchanged — TM12 + L1–L7 budgets untouched (no new writes on the message path).
- ✅ `GET /admin/api/outbox?site_id=` (owner-only): pending rows with reason, attempts, parked flag, visitor, 80-char snippet, delivery target (owner / member name — member rows LEFT JOIN `team_members`), + counts {total, parked, retrying}. ≤50 rows oldest-first (no unbounded query). Healthy sites: zero counts, no card.
- ✅ `POST /admin/api/outbox/:id/replay?site_id=` (owner-only): runs ONE delivery attempt NOW through the drain engine. Delivered → row clears + anchor stored; failure → row stays on its schedule with the FRESH reason surfaced to the owner. Moot rows clear without sending (message deleted, member removed, anchor already present — idempotent by construction).
- ✅ `POST /admin/api/outbox/:id/dismiss?site_id=` (owner-only): the explicit stop for rows that can never deliver (bot blocked for good, visitor gone). The chat message survives — only the retry stops. Without this, a permanently-failing row could never leave the card.
- ✅ Owner-only by design (delivery health = management surface, same split as team invites/settings; members get 403 `member_forbidden`). Cross-owner site_id AND cross-owner row id → 404 (row ownership re-checked against the row's own site_id, not just the URL).
- ✅ Mini App Home: warning card appears only when pending > 0 (`⚠️ N notifications not delivered · parked/retrying`), tap expands the rows with **Send now** / **Dismiss**; both actions re-fetch so delivered rows vanish and failed replays show the fresh reason. Owner role only (members never fetch the endpoint). Zero steady-state cost: the list query runs only while the Mini App is open.
- ✅ Tests OB1–OB10: list fields + counts, cross-owner 404s (site id and row id), member 403, parked-replay-failure (retained, attempts+1, fresh reason, still parked), deleted-message replay (cleared, delivered:true), member copy with anchor present (cleared without send), member copy for removed member (cleared, never sent), unclaimed-site replay (gentle cadence, NOT parked — the reachable state is the wizard-before-Start owner, ownership on `owner_telegram_user_id`), dismiss idempotence + message survival, healthy-site zero counts. **Result: 87/87 green** (77 + 10), typecheck clean.
- ✅ Docs: api.md (endpoints + capability table + outbox section), troubleshooting.md (the outbox-card mode as the first owner entry: blocked bot, unclaimed site, regenerated token — what replay/dismiss do), README (Operations outbox line + FAQ "what if Telegram is down / I blocked the bot — do messages get lost?"). No migration — the 0002/0008 schema already carried everything this pass needed.

## Pass 8 — Mini App workspace switching (2026-12-25)

The Deferred list's last UX item: a Telegram account that owns a business AND joined a team previously saw only its own dashboard (ownership beats membership) and had to answer the team from Telegram. Now the Mini App switches between workspaces. initData's default resolution is UNCHANGED (own business first) — switching is an explicit user action.

- ✅ `workspacesFor(env, tgUserId)` — the businesses one Telegram account can operate: own registered business (or legacy first site), then every PREMIUM team joined (own-first, `joined_at` order). Downgraded teams drop off the list automatically (same instant-pause rule as the message path). Indexed lookups only: `accounts(telegram_user_id)` + `team_members(telegram_user_id, site_id)` (0009).
- ✅ `GET /admin/api/session` gains `workspaces` for BOTH roles (also serves as the refresh path when memberships change between visits).
- ✅ `POST /admin/api/switch {site_id|null}`: identity = the signed session cookie (either role); the TARGET role is re-verified from D1 at switch time — account ownership → owner cookie, live premium membership → `m.`-domain member cookie pinned to that site. Passing your own business site id (or `null`) normalizes to owner mode. A removed membership, a downgraded team, an unrelated site, and a nonexistent site all get the SAME 403 (no existence oracle); a member-only account switching to null gets a 403 pointing at /register/. The response mirrors the session shape so the client enters the workspace directly. Switching grants nothing Telegram itself wouldn't grant via initData — same assertions, same cookie domains.
- ✅ Mini App: header business name gains the ⇅ affordance when >1 workspace; tap → bottom sheet (own = 🏠 Owner — full dashboard, teams = 🫂 Member — answering chats as <name>); switch → `POST /admin/api/switch` → re-enter dashboard in the new role; workspaces refresh from every switch + session response. Members keep every answer-only rule (the switch endpoint itself is role-symmetric; everything downstream re-verifies per request).
- ✅ Tests SW1–SW10: workspace listing + order, owner→member switch (member cookie + via_member reply + invite hidden + owner-only 403), member→own switch (owner cookie + owner-only endpoint succeeds), removed membership 403, downgraded team 403, member-only→null 403, unauthenticated 401, member of two teams (initData default + switch to the second + cross-team 404), no-oracle 403 parity, session restore after a switch. **Result: 97/97 green** (87 + 10), typecheck clean.
- ✅ Docs: api.md (switch endpoint + workspaces row + capability table + the section), troubleshooting.md (the owner-who-is-also-a-member entry), README FAQ (team answer entry extended). No migration.

## Pass 9 — self-serve password reset + premium codes (2026-12-25)

The Deferred list's last line: "Self-serve password reset / premium self-purchase — operator-assisted for now". Both are self-serve now, with no new external dependency — Telegram is the only channel, and a prepaid code stands in for a payment provider.

- ✅ Migration `0010_self_service.sql`: `password_resets` (user_id, `code_hash` = HMAC-SHA256(`pwreset:<user_id>:<code>`), attempts, 15-min expiry, used_at) + `premium_codes` (`pm-…` PK, note, redeemed_by/redeemed_at, revoked_at). Reset codes are never stored in plaintext — a D1 read alone cannot forge a reset.
- ✅ **Password reset via the shared bot**: `POST /api/password/reset/request {user_id}` issues a 6-digit code and DMs it to the account's BOUND chat with `AUTH_BOT_TOKEN`. The response is `{sent:true}` whether the ID exists, is unbound, or Telegram is unreachable — no account-existence oracle. One live code per user (a new request replaces the old); 5 requests/10 min/IP.
- ✅ `POST /api/password/reset/confirm {user_id, code, password}`: HMAC compare, generic error for wrong/expired (attempts+1), the FIFTH wrong entry deletes the row, a conditional `UPDATE … WHERE used_at IS NULL` makes the code single-use under concurrency, then the password changes and the owner is signed in (same cookie domain as the password login) with the row cleared. 10 confirms/10 min/IP.
- ✅ `/reset/` page (two steps: user ID → code + new password + confirm, resend-code button, auto-redirect to `/mini/`), and **"Forgot your password?"** under the Mini App login form.
- ✅ Change password for a signed-in owner: `POST /admin/api/password {site_id, current_password, new_password}` — owner-only (member 403), current password required, 5/10 min/IP, drops any outstanding reset code. Mini App **Home → 🔑 Password** opens a bottom-sheet form.
- ✅ **Premium codes**: `POST /admin/api/redeem {site_id, code}` — owner-only, one code = one business, once; the conditional consume means two businesses racing the same code produce one winner; unknown/used/revoked all return the same 404, and an already-premium business returns a plain 400 before the code is touched. The Mini App **Team** tab shows the redeem input on the free plan and re-renders into the premium team view after a successful redeem.
- ✅ Operator tooling: `scripts/mint-premium.mjs` generates `pm-…` codes in the lookalike-free alphabet, prints them plus the SQL, and inserts with `npx wrangler d1 execute standby-db --remote --command` when passed `--remote` (dry run by default). Revoking a code is one `UPDATE premium_codes SET revoked_at`.
- ✅ Tests PR1–PR8 (reset request/no-oracle/unbound/rate limit/wrong code/5-wrong-kill/valid code/validation+expiry), CP1–CP2 (change password, member 403), PC1–PC3 (invalid codes, valid redeem + single use, already premium). **Result: 110/110 green** (97 + 13), typecheck clean. No new writes on the message path — the L1–L7 measured budgets are untouched.
- ✅ Docs: api.md (reset endpoints, password + redeem routes, premium-codes section, rate limits), troubleshooting.md (reset/change-password entries, the premium-code operator entry, plan upgrade), README FAQ + layout/rules. No deploy-step changes.

## Pass 10 — payment-provider webhook (auto premium) + contact details everywhere (2026-12-25)

The Deferred list's last line: "Payment-provider checkout that mints premium codes automatically — redemption is done; only minting is still a manual operator step." The receiving half is now deployed: any provider (Stripe / Paddle / Telegram Payments) can be wired by pointing its webhook at us — the checkout page at the provider is the only thing that still lives outside this repo. Plus a Pass 4 gap found during audit: the customers list never returned the lead-form contact details the widget collects.

- ✅ Migration `0011_payment_events.sql`: `payment_events (event_id PK, user_id, created_at)` — the event id IS the idempotency ledger; providers retry webhooks by contract and a replayed event must never upgrade twice (same single-live-row discipline as team_invites / password_resets).
- ✅ `POST /api/payments/webhook` (`src/handlers/paymentsWebhook.ts`): header `X-Payment-Secret` vs `PAYMENT_WEBHOOK_SECRET` (constant-time; new wrangler secret — same trust level as `SHARED_WEBHOOK_SECRET`, i.e. whoever holds it can upgrade accounts, rotate accordingly). Body `{event_id, user_id, note?}`. Behavior: unknown user → 404 (the provider retries and surfaces the mapping misconfiguration); duplicate event → `{duplicate:true}` acked, nothing re-applied; already premium → `{already:true}` (second payment recorded, not re-applied); otherwise plan flips to premium, a ledger row lands in `premium_codes` **pre-redeemed** (`payment:<event_id>` in the note — a payment-minted code can never be re-redeemed by anyone), and the owner gets a best-effort welcome DM. Plan flip + ledger row commit in ONE D1 batch.
- ✅ **Contact details everywhere (the Pass 4 gap):** `GET /admin/api/customers` now returns `v.email, v.phone` (the Mini App already rendered them — they were always empty), and `customers.csv` gained the `email,phone` columns. The legacy dashboard SPA's customers table gained a Contact column, so the browser dashboard shows what the widget collects.
- ✅ **Outbox card in the legacy dashboard (Pass 7 parity):** `#/site/:id` now shows the same warning card as the Mini App Home tab — reason, attempts, parked flag, snippet, target, **Send now** / **Dismiss** through the same endpoints; healthy sites render nothing.
- ✅ Tests PW1–PW7 (secret gate, unknown user, valid purchase + spent ledger code, provider retry idempotence, body validation, already-premium, wrong method) + CD1–CD2 (customers list email/phone + CSV columns + cross-owner 404). **Result: 119/119 green** (110 + 9), typecheck clean. No new writes on the message path — the L1–L7 measured budgets are untouched.
- ✅ Docs: api.md (payments webhook + customers rows), troubleshooting.md (operator entry "Connecting a payment provider" — secret, endpoint, mapping, ledger, 404 meaning; CSV columns note), app README (secrets list incl. SHARED/PAYMENT, layout tree, FAQ), root README (accurate app summary, series v2.2), wrangler.jsonc secrets comment.

## Pass 11 — premium checkout page: the Buy button (2026-12-26)

The Deferred list's last line: "the webhook that auto-upgrades is deployed; what remains is provider configuration + the buy button." The buy half is now in the repo: a public `/premium/` page, one config endpoint that serves the operator's provider checkout link, and Buy entry points from the Mini App Team tab and the landing footer. Wiring any provider is now TWO non-secret vars — zero code.

- ✅ `GET /api/premium/checkout` (`src/handlers/premiumApi.ts`, routed in `index.ts`): public, sessionless, zero D1 reads — returns `{ok, url, price}` from the optional vars `PREMIUM_CHECKOUT_URL` + `PREMIUM_PRICE_LABEL`. A malformed or non-HTTPS URL is served as `null` (never thrown, never opened) — a checkout link can't become a `javascript:` vector; the price label is trimmed to 60 chars. Unset vars are a normal state (`url:null`), not an error.
- ✅ `public/premium/index.html` — the checkout page (same dark design system as `/register/`): what premium unlocks (team answering owner+9, member Mini App, multiple businesses, workspace switching), the price line, and the **Buy** button — inside Telegram it goes through `Telegram.WebApp.openLink` (anchors are unreliable in webviews), in a browser a normal new tab. `?user=sb-…` shows the buyer's user ID with a copy button — the thing the provider must send to the webhook. No checkout configured yet → the graceful fallback: redeem a code (link to `/mini/`) or ask in the bot.
- ✅ Entry points: the Mini App **Team** tab's free-plan card gains a **Get Premium →** button (owner-only — members never see it, same rule as the redeem box) linking `/premium/?user=<user_id>`; the landing footer links `/premium/`. `GET /admin/api/session` (owner) now carries `user_id` (all three login paths already returned it) so the Mini App can build that link.
- ✅ `wrangler.jsonc` documents both vars (commented — unset is the correct default until a provider is chosen); `Env` type extended. No migration, no new writes on the message path — L1–L7 budgets untouched.
- ✅ Tests CK1–CK4 (`tests/checkout.test.ts`): vars served through the endpoint; unset → `{url:null,price:null}`; `http://` / `javascript:` / garbage / `data:` all served as `null` (and an over-long price trimmed); owner session carries `user_id`; `/premium/` serves the page. **Result: 123/123 green** (119 + 4), typecheck clean.
- ✅ Docs: api.md (`GET /api/premium/checkout` + the session `user_id` note), troubleshooting.md (operator entry "The Buy button" — the two vars, deploy command, fallback behavior), app README (tree, vars table, premium bullets, FAQ, secrets list), landing footer.

## Deferred (not promised by any prompt)

- ~~The checkout page itself at a payment provider~~ — resolved differently by Pass 21: the owner chose manual bKash verification (send money by hand → TrxID + time claim → operator verifies from Telegram) as the primary premium path; the provider webhook + Buy button remain as an optional extra for card/international payments, wired by the same vars as before. Nothing outstanding.

## Pass 12 — live demo page + measured live E2E (2026-12-26)

"ক্লায়েন্টের সাইটে উইজেট কীভাবে দেখাবে" — answered with a page instead of prose: `/demo/` is a fake client shop (Bengal Coffee Roasters) that embeds the widget the exact way a customer installs it, plus a live end-to-end check of the production pipeline.

- ✅ `public/demo/index.html`: a self-contained fake client site (own palette/serif type — deliberately NOT the Standby look, so it reads as "your site"), the two-line embed snippet displayed in a code block, and the **real** widget installed with the seeded demo site's site_key. The launcher, iframe chat, WS push and poll fallback all run against production from the page itself. Landing footer links it.
- ✅ Live E2E measured on try.standby.im (sandbox → production): `POST /api/register` issued a fresh business (user_id + site_key + snippet in one response) → visitor `bootstrap` → two `POST /api/chat` messages on one cookie session (same session id — continuity works) → `poll` returns the history → D1 check: both messages landed in `pending_notifications` with `last_error: 'site unclaimed'` — the exact designed behavior for a business that hasn't bound its owner chat yet (the outbox delivers the moment the owner claims; the cron drain retries on its 5-min cadence). Telegram side verified: `getMe` → @standbyimbot, `getWebhookInfo` → shared webhook registered with the secret, 0 pending updates, no last error. Test business then deleted from D1 (sites cascade; the two outbox rows removed explicitly — `pending_notifications` has no FK by design).
- ✅ No code-path changes (static page only) — the 123-test suite and L1–L7 write budgets are untouched.


## Pass 13 — corporate landing redesign, Bangla (2026-12-26)

"ল্যান্ডিং পেজ আরও প্রফেশনাল ডিজাইন কর — সব ফিচার ভিজ্যুয়াল সহ, কিভাবে কাজ করে, কিভাবে অন্যদের চেয়ে বেশি সুবিধা" — full rewrite of `public/index.html` as a corporate, market-facing page in Bangla (the owner's language; English kept for technical terms). Same facts, new presentation:

- ✅ Structure: sticky header + section nav → hero → navy stats strip → 12 feature cards (inline SVG icon sprite; premium ones tagged) → 4-step "how it works" + SVG flow diagram (visitor → Worker → Telegram → Mini App, dashed return arrow for the anchored reply) → side-by-side round-trip mock (widget panel ↔ Telegram card+reply) → dark security band (4 layers) → ✓/✗ comparison table (inbox tools / Telegram-link widgets / bridges / helpdesks) → plans (৳০ free vs premium → `/premium/`, no invented price) → 2-line install band with the real snippet → free-tier honesty (kept, measured numbers) → FAQ (`<details>`, no JS) → final CTA → footer. All numbers carried over from the measured load test (9 rows/message, ~5,300 conversations/day, 2 KB widget, 123 tests) — nothing invented.
- ✅ Visuals are hand-built CSS/SVG, zero external assets: a browser-window mockup with the widget panel open and a floating Telegram notification card showing the exact reply loop; icons via one `<symbol>` sprite.
- ✅ Responsive: 3→2→1 column collapses, nav hidden ≤860px, floating card hidden on small screens, tables scroll inside `overflow-x:auto` wrappers. Verified in a headless browser at 1280px and 375px: `scrollWidth == clientWidth` (375) after fixing an install-band grid blowout (`min-width: 0` on grid items — a `white-space: pre` code block was pushing the track to 551px).
- ✅ Asset gotcha discovered: `wordmark-color.png`'s text half is **white** (built for dark backgrounds) — invisible on the white header. Header now uses `icon.png` + styled HTML text; the white wordmark stays in the navy footer.
- ✅ No code-path changes — 123 tests and L1–L7 budgets untouched; deployed and verified live (https://try.standby.im/).

## Pass 14 — international SaaS landing, English (2026-12-26)

"সব হবে ইংরেজিতে, একটা ইন্টারন্যাশনাল সাস প্ল্যাটফর্মের মত করে" — full rewrite of `public/index.html` in English (`lang="en"`), styled as an international SaaS platform. Same verified facts, sharper packaging:

- ✅ Structure kept from Pass 13 (it proved out visually) and elevated: sticky header + nav (Features / How it works / Compare / Pricing / FAQ, Log in, "Get started — free") → hero → **new "Drops into any stack" pills strip** (WordPress / Shopify / Webflow / Wix / Squarespace / Static HTML / React — honest: a script tag runs on all of them) → navy stats strip → 12 feature cards → 4-step how-it-works + SVG flow diagram → side-by-side round-trip mock → dark security band → ✓/✗ comparison table → pricing (Free $0 vs Premium → `/premium/`, no invented price) → 2-line install band with the real snippet → free-tier honesty → FAQ → gradient final CTA → footer.
- ✅ Copy translated to international SaaS tone (benefit-led, no fluff); all measured numbers carried over unchanged (~2 KB widget, WebSocket push, ~5,300 conversations/day, 9 rows/message, 19 rows/round-trip, 100k/5M/100k free-tier limits, 123 tests, $5/month escape hatch). No fake logos, testimonials or uptime claims.
- ✅ Hero chips adjusted for the SaaS convention ("No credit card required" replaces the 2 KB chip — the stat lives in the strip); line-height tightened to 1.6 for Latin text; `lang="en"` + English meta/OG.
- ✅ Verified headless at 1280px (`scrollWidth == clientWidth`, 1280) and 375px (375 == 375, no overflow); the Pass 13 `min-width: 0` grid fix is carried in the CSS so the install band can't blow out. Full-page screenshots inspected for both widths.
- ✅ No code-path changes — static page only; 123 tests and L1–L7 budgets untouched; deployed and verified live (https://try.standby.im/).

## Pass 15 — concise copy, bigger/bolder type (2026-12-26)

"make it straight forward / ফন্ট বড় / কম কথায় সব কথা / ভিজ্যুয়াল সহ" — same structure and every topic kept, but the page now reads at a glance:

- ✅ Typography scaled up across the board: h1 → clamp(2.5rem, 6vw, 4rem) w800, h2 → clamp(1.9rem, 4.4vw, 2.75rem), body 16.5px, feature titles 19.5px w800, stats up to 2.6rem, bigger buttons/nav/FAQ; line-height tightened to 1.55.
- ✅ Copy cut to one line per item, nothing dropped: 12 feature cards, 4 steps, security items, comparison cells, plan lists, FAQ answers — all shortened; section subheads are one sentence.
- ✅ Honesty section became 3 scannable cards (Free tier · ~5,300/day measured · $5/mo escape hatch) with the same numbers; all visuals kept (hero browser+Telegram mock, stack pills, flow diagram, side-by-side round-trip, snippet, comparison table).
- ✅ Verified headless at 1280px and 375px (scrollWidth == clientWidth both); full-page screenshots inspected. Deployed; 123 tests and code paths untouched.

## Pass 16 — mobile menu + header/hero gutters (2026-12-26)

"মোবাইলে মেন্যু বাটন / হেডার-হিরো বাকি ডিজাইনের মত left-right spacing" — two fixes:

- ✅ **Gutter bug found and fixed**: `header .bar` and `.hero` used shorthand paddings (`14px 0`, `64px 0 56px`) that outranked `.wrap`'s `padding: 0 24px` in the cascade — so header and hero content hugged the container edge while every other section sat 24px inside. Switched both to `padding-top`/`padding-bottom` only; side spacing now comes from `.wrap`. Verified numerically: at 1280px logo, hero h1 and the features eyebrow all start at x=104; at 375px both sit at x=24.
- ✅ **Mobile menu**: hamburger button (42px, bordered, ☰ ⇄ ✕ swap via `aria-expanded`) shown ≤860px where `nav.main` hides; dropdown `<nav class="mobilenav">` inside the sticky header with the 5 anchors + Log in + blue "Get started — free" CTA. Closes on link click; plain JS, no dependencies. ≤560px the header keeps only logo + burger (CTA lives in the menu).
- ✅ Verified headless: 375px menu closed + open screenshots, 1280px desktop (burger hidden, menu hidden, alignment 104/104/104); `scrollWidth == clientWidth` at both widths. Deployed (https://try.standby.im/); 123 tests and code paths untouched.

## Pass 17 — photo exchange, web chat ⇄ Telegram (2026-12-26)

"ছবি আদান-প্রদান ওয়েব চ্যাটে" — images now flow BOTH directions with the same security spine (anchor, isolation, outbox, dedupe) and zero change to the D1 write-budget math.

- ✅ **Storage**: KV (`CACHE` binding) under unguessable `media:<id>` keys — the wrangler.jsonc free-tier contract bans R2, KV needs no new binding. ≤2 MB, type sniffed by magic bytes (JPEG/PNG/WebP), 90-day expirationTtl keeps the 1 GB free quota bounded. Served at `/api/media/:id` with `immutable` + `nosniff` + sandbox CSP: capability-URL access (same trust rule as site keys), repeat views edge-cached → zero KV reads. D1 gains 3 columns (`media_id/w/h`) via `0012_media.sql` — no new rows, no indexes; 9 rows/message unchanged.
- ✅ **Visitor → owner**: widget 📎 → canvas resize to ≤1280px JPEG (flattens transparency, strips EXIF) → `POST /api/chat/media` (raw bytes, signed cookie, media-specific DO limits 10/min + 30/day session, 30/min IP) → optimistic bubble from the LOCAL blob (instant, zero KV reads) → `POST /api/chat {media_id, caption}` → owner notification is a real **multipart sendPhoto** with the same 3-line card caption + force_reply anchor; team fan-out sends the photo to members; **outbox drain retries the photo** (KV bytes outliving the 24 h park; a KV miss degrades to the caption text, never dropped).
- ✅ **Owner → visitor**: `msg.photo` (largest variant) or image documents accepted on all three reply paths (site bot, shared bot, team member — membership re-verified as always). getFile → download → KV → D1 row → `pushOwnerMessage` now carries `{id,w,h}` (DO event table ALTER-guarded by PRAGMA check). Download failure degrades to `📷 <caption>` text — the words survive even when Telegram is down.
- ✅ **Widget UI**: attach button + client resize + lightbox (click/Esc). Side fix while there: a `seen[]` id-set now dedupes poll vs WebSocket-replay bubbles (a duplicated owner bubble previously rendered twice on reconnect; images would have doubled KV reads).
- ✅ **Tests**: `tests/media.test.ts` — 8 cases (MD1–MD8): upload auth, magic-byte sniff, 2 MB cap, upload→serve byte-identical round trip + KV metadata + 404s, chat media row + dims + poll media ref + outbox row, outbox replay attempts the multipart sendPhoto (attempts+1), owner photo reply degradation (📷 text), non-reply photo never broadcasts + redelivery deduped. **131 tests green** (123 + 8). Found+fixed en route: `handleChatPost` still required `body.text` — photos with empty captions were 400s.
- ✅ **Live E2E** (try.standby.im): bootstrap → signed cookie → PNG upload → serve (bytes identical, `image/png`, immutable) → chat send with media → **delivered:true** → D1: `telegram_message_id` anchored, dims stored, outbox empty. The demo site's owner received the real photo card in Telegram.
- ✅ Landing + README updated (photo mention in the inbox card + FAQ, test counts 123→131, file-storage FAQ rewritten, tree: media.ts + 0012).

## Pass 18 — AI-agent install: manifest, agent REST API, MCP server (2026-12-26)

"কেউ AI দিয়ে উইজেট ইন্সটল করতে চাইলে এক প্রম্পটেই হয়" — the widget is now agent-installable end-to-end: any AI coding agent (Cursor, Claude Code, Copilot…) reads a manifest, gets a scoped key, injects the snippet, verifies the customer page, and fires a real Telegram test message. Two transports, one implementation.

- ✅ **Agent API keys** (`0013_api_keys.sql`): one key per account, `sbk_` + 64 hex, plaintext shown ONCE; D1 stores only HMAC-SHA256(MASTER_SECRET, 'apikey:<key>') + a display prefix. Owner-side lifecycle in the Mini App Team tab (🤖 Install with AI): create / status / rotate / revoke (`/api/mini/apikey`, owner session only). Last-used stamp: ≤1 D1 write/hour/key.
- ✅ **REST transport** (`handlers/agentApi.ts`): `GET /api/agent/manifest` (no auth — the spec any agent reads first) + `/api/agent/v1/{site, site/snippet, site/config, site/test-message, site/verify-install, site/health}` with Bearer auth. Strict config validation (agents prefer 400s over silent fallbacks). test-message runs the REAL commit→notify→outbox flow (exported `insertVisitorMessage`); verify-install fetches the customer page (public hosts only — localhost/private ranges blocked) and returns checks {loader_tag, STANDBY config, site_key} + advice. Rate limits per key in the DOs: test 5/h, verify 10/h, config 30/min. CORS: `*` with preflight — browser agents call cross-origin.
- ✅ **MCP transport** (`handlers/mcp.ts`): `POST /mcp`, stateless streamable-HTTP JSON-RPC 2.0 (no SDK, no sessions; notifications → 202, GET → 405, batches supported). `initialize` echoes the client's protocol version; `tools/list` exposes 7 `standby_*` tools wrapping the same handlers as REST; `tools/call` tool-errors are `isError:true` results, auth failures are JSON-RPC `-32001`. Key auth required for tools only (initialize/ping open). Added `/mcp` to `run_worker_first`.
- ✅ **Human surface**: `/install/` — the ready-made prompt (key auto-injected as typed), MCP client config JSON, manual snippet fallback; `llms.txt` for agent discovery; landing card "Install with AI"; Mini App Team tab card with key gen + one-tap prompt copy.
- ✅ **Tests**: `tests/agent.test.ts` — 14 cases (AG1–AG8 REST: manifest, 401s, key lifecycle incl. rotate-kill + revoke + D1-never-saw-plaintext, site/snippet, strict config, real test-message row + outbox, verify-install diagnosis + private-URL 400, health; MC1–MC6 MCP: unauth initialize, -32001 tools gate, 7 tools, get_site/configure via MCP landing in D1, test-message, isError/-32601/ping, 202/405/batch). **145 tests green** (131 + 14).
- ✅ **Live checks** (try.standby.im): manifest 200 (7 REST + 7 tools), /install/ 200, llms.txt 200, MCP `initialize` echoes 2025-03-26 + serverInfo, tools/list without/fake key → -32001, GET → 405, notification → 202. A live verifier account was registered (`sb-rhmvzetzp`): password login correctly demands Telegram binding first (the bot guard working as designed) — after the owner sends that user ID to @standbyimbot, the full authenticated loop (key → MCP tools → delivered test message) runs with zero code changes; the authenticated paths are proven by the 14 in-Workers tests on real D1/DO semantics.

## Pass 19 — voice notes & PDF files, web chat ⇄ Telegram (2026-12-26)

The natural continuation of the Pass 17 photo spine: **voice + document exchange in both directions**, same security spine (anchor, isolation, outbox, dedupe), same free-tier contract (no R2, no new bindings, no new D1 rows — the kind and display name ride the message row that already exists).

- ✅ **Kinds**: `media:photo|voice|file` everywhere — upload param, KV metadata (`{t,w,h,k,n,d}`), D1 (`media_kind` + `media_name` via `0014_media_kinds.sql`), poll refs, DO push frames, widget bubbles. Pass 17 rows (no kind) are photos by definition — an upload with no `kind` param still defaults to photo, so a cached Pass 17 widget keeps working unchanged.
- ✅ **Upload** (`/api/chat/media`): kind-decided magic-byte sniff — photo JPEG/PNG/WebP, voice OggS/EBML/MP3/WAV/ftyp (every MediaRecorder output Telegram or a browser produces), file `%PDF-` only. Cross-kind bytes are rejected (a PNG claimed as voice never lands in KV); `name` sanitized (≤80 chars, control chars stripped); `dur` clamped. Same DO limits (10/min + 30/day session, 30/min IP), same 2 MB cap.
- ✅ **Visitor → owner**: `sendOwnerMediaNotification` (one implementation, four Telegram methods): photo → sendPhoto; OGG voice → **sendVoice** (true voice-note waveform) with duration; Chrome/Safari recorder formats (webm/mp4/mp3/wav) → **sendAudio** (playable player, visitor name as title); file → **sendDocument** with the display name. Team fan-out and the outbox drain use the same kind-aware path; a KV miss degrades to the caption text with 📷/🎙/📎 — the words are never dropped.
- ✅ **Owner → visitor**: replies carrying `msg.voice`, `msg.audio` or a document route through the same anchor JOIN as text (member replies re-verified as always) → getFile → download → re-sniff → KV → D1 row (`media_kind`) → widget **audio player bubble** (voice) or **file card** (PDF, `inline` serve). Download failures degrade to '🎙 Voice message' / '📎 <name>' text — nothing is lost silently. A non-PDF document reply gets an honest explanation ("Standby forwards PDF files only") and writes no row.
- ✅ **Unsupported kinds get an explanation instead of silence** — the UX hole this pass exists to fix: an owner replying with a video/sticker/animation previously got NOTHING (the update was dropped at the webhook gate). Now owners and members get an explanation card ("Standby delivers text, photos, voice notes and PDF files…") exactly once per update (after dedupe); strangers stay silent — they must learn nothing. The per-site webhook gets the same behavior.
- ✅ **Widget**: 📎 opens a small menu (Photo / File); 🎙 recorder button (feature-detected MediaRecorder, hidden where unsupported) — tap to record, tap to send, 2-minute hard cap, 1-second minimum; the iframe loader now carries `allow="microphone"` (getUserMedia in a cross-origin iframe is denied without it, and it can't be requested later). New bubbles: `<audio controls>` player for voice (with an open-download link fallback for old Safari's no-Ogg/Opus), file card for PDFs. Optimistic bubbles preview the local blob as before.
- ✅ **Tests**: `tests/voice.test.ts` — 12 cases (VA1–VA12): voice round trip + KV metadata + serve headers, cross-kind rejection (all three mismatch directions), PDF upload + name sanitize + inline serve, back-compat no-kind upload, voice chat send (row kind + poll ref + outbox), PDF chat send (kind + name + poll ref), outbox replay attempts the multipart send, owner voice/audio/PDF replies degrade with kind-specific text, unsupported video reply never writes a row, stranger sticker dedupes with zero rows. **Result: 157 tests green** (145 + 12), typecheck clean. No new rows on the message path — the L1–L7 measured budgets are untouched.
- ✅ **Docs**: api.md (`POST /api/chat/media` kind param + serve behavior), troubleshooting.md (what exchanges, the audio-file-vs-voice-bubble note, degradation rules), app README (tree, 157 tests, storage FAQ rewritten), landing (inbox card + FAQ), llms.txt.

## Pass 20 — live-chat feel: typing indicator, spring panel, chat icon (2026-12-26)

"উইজেট আরও প্রফেশনাল/রেস্পন্সিভ, মেসেজ লাইভ, টাইপিং উঠবে, আইকন হবে চ্যাট আইকন, নিচে Supported by Standby.im" — the widget becomes a proper live-chat surface, and every claim in it is honest:

- ✅ **Typing indicator (three dots, 4 s presence)**: `SessionRoom.pushTyping()` broadcasts an ephemeral `{type:'typing'}` frame to live sockets — zero D1, zero event log (presence is not a message; reconnects catch up on messages, never on typing). Two GENUINE triggers: (1) `POST /admin/api/typing` — the Mini App reply box pings it while an owner/member composes (client throttle 1 req/1.5 s; DO window 30/min, throttle → `{typing:false}`, never an error; owner OR member — both answer); session ownership verified → cross-site 404, no oracle. (2) an owner's voice/photo/PDF reply lights it for exactly the getFile→download window the work is actually in flight. **Honest limitation, stated in the docs**: Telegram's Bot API never tells bots when a user starts typing, so a reply typed in Telegram itself appears the instant it lands (sub-second over the live socket) — there is no earlier signal to show.
- ✅ **Panel choreography (widget.js)**: one GPU transform (scale from the launcher corner, `transform-origin` per position) + opacity on a spring curve `cubic-bezier(.22,1.2,.36,1)` 340 ms; closed = `pointer-events:none`, NOT display:none — the iframe stays mounted (state, WebSocket, scroll intact) so reopen is instant and free. Launcher icon: inline SVG **chat bubble** that morphs to ✕ (rotate+fade crossfade), hover scale 1.08. `prefers-reduced-motion` → opacity-only. Loader still ~2 KB gzipped with all of that inside.
- ✅ **Live transport hardened**: WS reconnects forever with capped exponential backoff (1 s → 15 s, reset on hello) instead of the old permanent poll-fallback after two tries — a DO hiccup no longer demotes the session for the page's life; the poll stays as the safety net; `visibilitychange` → immediate poll + fresh WS attempt. Instant reply path (inline webhook → DO fan-out) and instant Telegram notification (inline send on the POST) were already there and are untouched.
- ✅ **Message polish**: read receipts turn accent-colored (`✓✓` bold in the site color), bubbles animate in with a softer cubic-bezier, and the **Supported by [logo] Standby.im** footer bar rides the bottom of every panel (bold brand, logo, link — honest, unobtrusive, 10.5 px).
- ✅ **Tests**: `tests/typing.test.ts` — 6 cases (TY1–TY6): 401 unauth, owner typing broadcast + zero-D1 + nothing in the event log, cross-site 404 no-oracle, bad id 400, 31-in-a-minute throttled-but-never-an-error, premium member typing allowed (real initData HMAC login). **Result: 163 tests green** (157 + 6), typecheck clean. No migration, no new writes on the message path — L1–L7 budgets untouched.
- ✅ **Docs**: api.md (typing endpoint section), troubleshooting.md (when the visitor sees typing + the Telegram Bot API limitation + why first-open is one round-trip and reopens are free), app README (widget lines, 163 tests), loader header.

## Pass 21 — manual bKash verification: send money → TrxID + time → operator approves from Telegram (2026-12-26)

The owner's instruction, plainly: "পেমেন্ট প্রোভাঈডার কেন লাগবে এখানে? … একটা বিকাশ নাম্বারে ম্যানুয়ালি সেন্ড মানি করে ট্রাঞ্জেকশন আইডী এবং টাঈম দিয়ে ভেরিফিকেশনের জন্যে আবেদন করতে হবে এমন সিস্টেম রাখতে চাই।" Answered with the system itself: the provider path Pass 10 built stays as an optional extra (its only reason to exist was automation — a purchase that upgrades with no human in the loop), but the primary premium purchase flow for this deployment is now manual bKash — no provider account, no provider fees, Bangladesh-native.

- ✅ **Migration `0015_bkash_claims.sql`**: `bkash_claims` (id, user_id, trx_id **UNIQUE**, amount, sender, sent_at verbatim local time, status pending/approved/rejected CHECK, operator_note, created_at, reviewed_at) + `(status, created_at)` index. Anti-replay is in the schema: one bKash transaction can ever upgrade one business once — a replayed screenshot hits the UNIQUE and 409s. The review flip is a conditional UPDATE (`WHERE status='pending'`), the same single-live-row discipline as team_invites / password_resets / payment_events.
- ✅ **Claim submission** (`POST /api/premium/bkash-claim`, `src/handlers/bkash.ts`): public, IpGuard 5/hour/IP. Validation: user_id registered (404 unknown), trx_id normalized UPPERCASE 8–12 alphanumeric (the bKash confirmation-SMS shape), amount optional digits, sender optional BD mobile `01[3-9]……`, sent_at the local date-time from the confirmation within the last 7 days (UTC-parsed with a day-wide future allowance so the +06:00 offset never bites; stored verbatim — the operator compares against the bKash app's own clock). One live pending claim per buyer (400), already-premium refused before insert (400). `GET /api/premium/bkash-status?user_id=` returns the latest claim so the page can say under-review / approved / declined.
- ✅ **Operator review in Telegram**: with `OPERATOR_CHAT_ID` set, every claim DMs the operator a card (business + user id, TrxID, stated amount vs the price line, buyer's date-time and number) with ✅ Approve / ❌ Reject inline buttons (`callback_query` handling added to the shared webhook — new update type, gated to the operator; non-operator presses get a toast and change nothing). ✅ → `grantPremium` (extracted from the payments webhook into `src/lib/premium.ts`, both callers share it now) → plan flips, a pre-redeemed ledger row `bkash:<trx>` lands in `premium_codes` (the same audit table codes and provider payments write), the buyer gets the 🎉 DM. ❌ → the claim closes rejected, the buyer is told to double-check and may re-submit a fresh TrxID. `/bkash` to the bot lists the pending queue (≤5 oldest first) with the same buttons — nothing is lost if the var was unset while claims arrived. Idempotent by construction: a double tap or Telegram redelivery lands on the conditional UPDATE; BC8 proves no second grant.
- ✅ **`GET /api/premium/checkout` extended** with `bkash: {number, type}` (BKASH_NUMBER/BKASH_TYPE vars; null when unset). The `/premium/` page now has three honest states: bKash configured → the send-money card (number + copy button, Send Money vs Cash Out wording by type) + the claim form (user id prefilled from `?user=`, TrxID, amount, date-time, optional sender; in-page validation, submit → pending-verification state; on-load status line when arriving with `?user=`); no bKash but a provider → the Pass 11 Buy button unchanged; neither → the graceful fallback (redeem a code / ask in the bot). The Mini App Team tab's **Get Premium →** button links here already — zero changes needed there.
- ✅ **Tests** `tests/bkash.test.ts` — 13 cases (BC1–BC14, one folded): body/time validation (too-old, far-future, bad shapes), unknown user, already premium, second pending claim, valid claim (row + verbatim time + no plan flip), TrxID replay 409, IP rate limit, status endpoint (pending/null/400), operator ✅ (claim approved + reviewed_at + premium + exactly one ledger row `bkash:<trx>`), double-approve idempotence, ❌ reject (free plan, no ledger, re-submit works), non-operator press changes nothing, /bkash from operator + stranger, OPERATOR_CHAT_ID unset still accepts claims, wrong methods, checkout serves/clears the bKash config, the page carries the form. **Result: 176 tests green** (163 + 13), typecheck clean. Zero new writes on the message path — L1–L7 budgets untouched (a claim is one D1 row, only after validation).
- ✅ **Docs**: api.md (bkash-claim + bkash-status endpoints, checkout bkash field, the three premium paths, rate-limit rows), troubleshooting.md (the operator entry "Manual bKash verification" — the vars, finding your chat id via @userinfobot, what the card shows, what to check in the bKash statement, anti-replay rules, coexistence with the provider path), app README (tree, vars table, premium bullets, FAQ), wrangler.jsonc vars comment.
- ✅ **Live, deployed and measured on try.standby.im**: migration `0015` applied to remote D1; worker deployed (version b80c7f51); `GET /api/premium/checkout` now carries the `bkash` field (null until the vars are set — backward compatible); live E2E: register → `POST /api/premium/bkash-claim` → `{claim_id, status:'pending'}` → D1 row verified (trx, amount, verbatim local time, pending) → replay refused by the one-pending-per-buyer guard → status endpoint live → stale time rejected 400 → smoke-test rows deleted. `OPERATOR_CHAT_ID` set in production as a deploy-persistent secret (the operator's own chat, 8414926360 — the demo site's claimer), so claim cards will flow the moment `BKASH_NUMBER` is set with the real receiving number.
