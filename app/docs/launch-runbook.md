# Standby — Launch Runbook (P7)

One founder, zero budget, ~2 hours/day launch week. Every asset below is
paste-ready; the only placeholders are links and screenshots. Metrics are
computed from D1 as-is — no new instrumentation exists or is needed.

Inputs: self-hosted repo live at github.com/abumdselim/sby, hosted demo
live at https://standby.im (the `try.` subdomain is a permanent alias; shared bot @standbyimbot, no token needed).

> **Host note (Pass 24):** the deployment runs single-host on the apex `https://standby.im` —
> the `try.` and `www.` hostnames are permanent aliases of the same Worker, and every snippet,
> AI-install prompt and link in this runbook prints the apex. Never print `try.` in a new asset.

---

## 1. Channel plan (ordered by founder-time ROI)

### Product Hunt — Tuesday 00:01 PT

- **Name:** Standby
- **Tagline (59 chars, no buzzwords):** Your website's chat lands in your Telegram — one script tag
- **Maker's first comment (honest, 168 words):**

> I built Standby because every chat widget wanted me to install *another* inbox, and I already have one: Telegram.
>
> Honest architecture notes, since PH loves them: it's one Cloudflare Worker with D1 (SQLite at the edge) as the source of truth, KV only as a read cache, and two Durable Objects — one hibernating WebSocket per chat session for sub-second push, one for rate-limit windows. The only external dependency is the Telegram Bot API.
>
> The interesting engineering problem was the free tier: D1 bills **index maintenance as rows written**, so the naive "3 rows per message" is really 9. I published a load test that measures the real write path — ~5,300 full conversations/day on the $0 plan, measured, not modeled. That number is in the README, with the test that produces it.
>
> Replies route by Telegram's reply anchor, so an owner can never broadcast to the wrong visitor — that bug is structurally impossible here, not just guarded against.
>
> Ask me anything about the capacity math, the outbox design, or why counters live in Durable Objects and never KV.

- **5 screenshot captions:**
  1. "One line of code on your site — that's the whole install."
  2. "The visitor sees a normal chat. They never know Telegram exists."
  3. "You see the message on your phone, with the page they were on."
  4. "Reply under the notification — it lands in their browser in under a second."
  5. "The measured capacity page: 9 rows/message, on a $0 plan."

### Hacker News — Show HN

- **3 titles (≤ 80 chars, no clickbait):**
  1. `Show HN: Standby – website chat that uses your Telegram as the inbox` (69)
  2. `Show HN: A chat widget that forwards to Telegram and back, on the free tier` (75)
  3. `Show HN: Standby – one-line chat widget, replies route via Telegram anchors` (74)
- **First comment = the technical angle. The free-tier capacity math IS the story:**

> The whole thing runs on Cloudflare's free tier, and the interesting part is figuring out what that actually buys. Worker requests (100k/day) suggest 25k messages/day — but that's wrong. D1 bills 100k rows *written* per day, and index maintenance counts as rows too. So a visitor message isn't "one INSERT": it's the message row, the session update, the reply-anchor update, plus five index entries — 9 rows when Telegram is reachable, 19 per full round-trip.
>
> There's a load test in the repo (`app/tests/load.test.ts`) that runs the real handlers against real D1, audits the live schema's indexes with PRAGMA, and prints the measured number: ~5,300 round-trips/day on $0. The README quotes the measured number, not the theoretical one.
>
> Replies route via `reply_to_message.message_id` → the exact visitor notification, scoped to the site — the broadcast-reply bug that plagues chat-to-Telegram bridges is structurally impossible.
>
> Everything else is one Worker, one D1, one KV (read-only cache), hibernating DOs for sockets and rate windows, and a D1 outbox so a Telegram outage never drops a customer message.

- **Rule:** reply to every comment in the first 3 hours. Set a timer.

### Reddit — 3 subreddits, per-sub angles, ~200-word bodies

**r/webdev** — angle: embed-snippet walkthrough (builders embed things daily).

> I kept losing customer questions in email, so I built the anti-inbox: a website chat whose inbox is the Telegram I already have open.
>
> The embed is one script tag — it lazy-mounts an iframe with a floating launcher (dark mode, mobile full-screen), the visitor never needs Telegram, and replies route back to the exact visitor's browser tab via WebSocket with a poll fallback.
>
> What might interest this sub specifically: the loader is ~2 KB, config (color/position/greeting/offline hours) is fetched at panel-open from the server, not baked into a build, and there's a honeypot field + per-session rate windows in a Durable Object. No CSS leaks into your page, no global variables except one (`window.STANDBY` config).
>
> It's open source (one Cloudflare Worker + D1 + 2 DOs, deployable on the free tier in 8 steps), and there's a hosted demo if you'd rather just paste a snippet. Both linked on the repo page. Happy to answer any embed/wiring questions — or tell me what would stop you from putting this on a client site.

**r/SideProject** — angle: build-in-public numbers.

> Launched my side project: a website chat widget that turns Telegram into the support inbox. Six weeks of evenings, one Cloudflare Worker, zero budget — the whole thing runs on the free tier, and I can tell you exactly what that buys because I measured it.
>
> The write path costs 9 D1 rows per visitor message (index maintenance counts as rows written — that's the number everyone gets wrong). Measured capacity: ~5,300 full conversations/day or ~11,100 visitor messages/day on $0. The load test that measures it is in the repo, same one CI runs.
>
> Numbers so far: [REPLACE WITH REAL — uptime %, messages routed, sites active]. The stack: TypeScript, one Worker, D1, hibernating Durable Objects for WebSocket push, KV as a read-mostly cache, a D1 outbox so Telegram outages queue instead of drop.
>
> The part I'm proudest of: owner replies route by Telegram's reply anchor, so sending an answer to the wrong customer is structurally impossible.
>
> What I'm still bad at: onboarding copy for non-technical owners. If you try the demo, tell me where you got confused — I'll fix it same day.

**r/Telegram** — angle: bots-community etiquette (contribute, don't dump links).

> Built something on the Bot API and would genuinely like the community's eyes on it: a website chat widget where the "backend" is a Telegram bot. Visitor types on a website → owner gets a card with ForceReply → reply routes back to that exact visitor.
>
> Bot-API details I ended up caring about, in case they're useful to anyone: per-webhook `secret_token` verification, `drop_pending_updates` on every `setWebhook` (so deploys don't replay), D1 as the send-rate ledger across worker restarts (Telegram's 1 msg/s/chat limit), and the reply-anchor idiom — `reply_to_message.message_id` scoped per site — which kills the "bot broadcasts to everyone" bug at the root.
>
> There's a shared-bot mode where one bot serves every site (tenant-scoped by chat id), or you can bring your own bot. Open source, free-tier deployable. Happy to go deeper on any of the webhook/rate-limit mechanics — that part was more subtle than the docs suggest.

### Telegram communities — 5 group archetypes + permission DM (120 words)

Archetypes (find one active group per archetype; never spam-post):
1. **Indie hackers / bootstrappers** groups — angle: $0 infra cost story.
2. **Web dev / freelance** groups — angle: one-tag embed for client sites.
3. **Small business owners** groups — angle: answer customers from your phone.
4. **No-code / site builder** groups (Carrd, Framer, WordPress) — angle: paste-into-footer.
5. **SaaS / side-project showcase** groups — angle: build-in-public with the capacity math.

**Permission DM to group admins (120 words):**

> Hi [NAME] — I built Standby, an open-source website chat widget that forwards visitor messages to the site owner's Telegram and routes replies back to the exact visitor. It's live at standby.im if you want to poke at it first. May I share it in [GROUP]? I'd write a short post tailored to the group — for a web-dev group, the one-tag embed; for a business group, answering customers from your phone. If self-promo isn't welcome, no problem at all — and if you'd rather I just answer questions about Telegram bots / Cloudflare Workers when they come up, I'd enjoy that too. Either way, thanks for running the group; I've gotten a lot out of it.

### GitHub as a channel

- **Topics tags:** `chatbot` `telegram` `live-chat` `cloudflare-workers` `d1` `durable-objects` `typescript` `widget` `customer-support` `saas`
- **Social preview description (repo About):** Website chat widget whose inbox is your Telegram. One Cloudflare Worker, free-tier deployable, replies route to the exact visitor. Live demo: standby.im
- **Discussions, seeded with 3 questions (post on launch day, self-answered):**
  1. *"Why do counters live in Durable Objects instead of KV?"* — KV free tier allows 1,000 writes/day; rate windows need a counter per message. DOs do it legally.
  2. *"What happens if Telegram is down when a customer writes?"* — commit-then-side-effect: the message is durable in D1 first, then a D1 outbox retries with exponential backoff for 24 h.
  3. *"Can I self-host and use my own bot?"* — yes; 8-step guide in app/docs/self-hosting.md, and per-site bots get their own sealed webhook.

---

## 2. Launch-week timeline (total 13.5 h ≤ 14 h budget)

| Day | Action | Time | Success signal |
|---|---|---|---|
| Mon | Dry-run the README quickstart on a clean clone (actually do it, don't skim); fix every snag; seed GitHub Discussions with the 3 Q&As | 2 h | Clone → first message with zero questions asked |
| Tue | **Product Hunt launch 00:01 PT**; maker comment up in minute 1; answer everything for 3 h; then hourly checks | 2 h | ≥ 100 upvotes or ≥ 3 comments from real users |
| Tue | **HN Show HN** ~08:00 ET (PH's afternoon, HN's morning); first comment = capacity math; reply to everything 3 h | 1.5 h | Front page for ≥ 2 h, or ≥ 10 points and a real technical thread |
| Wed | Reddit: r/webdev + r/SideProject posts (r/Telegram on Thu); send the 5 permission DMs | 1.5 h | ≥ 1 group says yes; ≥ 5 upvotes and one embed question |
| Wed | Support inbox hour: answer every DM/mention; each answer → same-day docs PR | 1 h | Zero unanswered messages overnight |
| Thu | r/Telegram post; ship any docs PRs the week's questions produced | 1 h | Bot-API thread with ≥ 3 technical replies |
| Fri | Metrics hour: run the D1 funnel + tripwire queries below; write findings into the worklog | 1 h | Every funnel number known; tripwires checked against thresholds |
| Sat | Uptime + outbox check (`/api/health` monitor, `pending_notifications` rows); fix anything red | 1 h | 0 parked messages; health green all week |
| Sun | Retrospective: which channel converted, what confused users; pick next week's ONE focus | 1.5 h | A written decision, not a vibe |

---

## 3. Metrics dashboard — every number is an existing D1 query

Run against the deployment database:
`npx wrangler d1 execute standby-db --remote --json --command "<SQL>"`

### North star — first owner reply per site per week

```sql
-- sites that got ≥1 owner reply in the last 7 days
SELECT COUNT(*) AS north_star_sites FROM (
  SELECT m.site_id
  FROM chat_messages m
  WHERE m.role = 'owner' AND m.created_at >= datetime('now', '-7 day')
  GROUP BY m.site_id
);
```

### Funnel (event → exact table.column)

| Step | Definition | Query |
|---|---|---|
| Repo view / clone | external (GitHub Insights) | — (not D1) |
| **Activated** | `sites.owner_chat_id IS NOT NULL` (owner pressed Start) | `SELECT COUNT(*) FROM sites WHERE owner_chat_id IS NOT NULL` |
| **Snippet installed** | site has ≥1 visitor message: `chat_messages.site_id` ∃ with `role='visitor'` | `SELECT COUNT(*) FROM sites s WHERE EXISTS (SELECT 1 FROM chat_messages m WHERE m.site_id = s.id AND m.role = 'visitor')` |
| **First visitor message** | `MIN(chat_messages.created_at)` per site where `role='visitor'` | `SELECT s.id, MIN(m.created_at) AS first_msg FROM sites s JOIN chat_messages m ON m.site_id = s.id WHERE m.role='visitor' GROUP BY s.id` |
| **First owner reply** (north star) | `MIN(chat_messages.created_at)` per site where `role='owner'` | `SELECT s.id, MIN(m.created_at) AS first_reply FROM sites s JOIN chat_messages m ON m.site_id = s.id WHERE m.role='owner' GROUP BY s.id` |

Time-to-convert (installed → first reply), the metric that tells you if owners actually answer:

```sql
SELECT AVG(julianday(r.first_reply) - julianday(v.first_msg)) AS days_to_first_reply
FROM (SELECT site_id, MIN(created_at) AS first_reply FROM chat_messages WHERE role='owner' GROUP BY site_id) r
JOIN (SELECT site_id, MIN(created_at) AS first_msg FROM chat_messages WHERE role='visitor' GROUP BY site_id) v
  ON r.site_id = v.site_id AND v.first_msg <= r.first_reply;
```

### Tripwires (honest format — each names its query)

1. **If < 10 activated sites within 72 h of PH+HN** (`SELECT COUNT(*) FROM sites WHERE owner_chat_id IS NOT NULL`) — the install friction hypothesis is wrong. Run a 5-user test (watch them install, silently) before writing more code.
2. **If activated → installed conversion < 40% after 7 days** (activated: `owner_chat_id IS NOT NULL`; installed: ∃ `chat_messages` row with `role='visitor'` for the site) — people claim sites but never embed the snippet. The wizard's snippet step needs work, not the landing page.
3. **If zero north-star replies by day 7** (`SELECT COUNT(*) FROM (SELECT site_id FROM chat_messages WHERE role='owner' GROUP BY site_id)`) — owners get messages but answer from Telegram isn't happening. Interview one owner before changing anything.
4. **If support burden > 1 GitHub issue per 2 activated sites** (issues count external; activated from query 1) — the docs are failing. Every support conversation must become a docs PR the same day (rule below), and the top issue's fix goes into the README's troubleshooting page within 24 h.

---

## 4. First-user support script (DMs to the first 20 users)

The rule that makes this cheap: **every support conversation becomes a docs
PR the same day.** If a second person could plausibly hit the same confusion,
the answer belongs in `app/docs/`, not just in the DM.

**Message 1 — within 24 h of their first activation:**

> Hey [NAME] — saw you connected [DOMAIN] to Standby, nice. One question: what did you install it on (WordPress, Shopify, a hand-rolled site)? Trying to learn where people actually embed it. If anything blocked you, tell me and I'll fix it today.

**Message 2 — if they haven't embedded within 48 h:**

> Noticed the widget isn't on [DOMAIN] yet — totally fine. Was anything unclear about the snippet step? If it's just a matter of time, ignore me. If a builder/platform wouldn't take the code, tell me which one and I'll write exact steps for it.

**Message 3 — after their first visitor message:**

> You got your first customer message through — that means the full loop works on your site. If you reply under that notification in Telegram, your answer reaches the visitor instantly even with their tab open. Anything feel off about how it landed on your phone?

**Message 4 — after their first owner reply (north star):**

> You just closed the loop end-to-end — message in, reply back, visitor got it. Quick one: is there anything you expected it to do that it didn't? That's my roadmap list, honestly.

**Message 5 — day 7 check-in:**

> One week in — is Standby still running on [DOMAIN]? If yes: anything annoying, even small? If you pulled it out: what was the reason? A one-line answer genuinely shapes what I build next, and I'd rather hear it raw.

*Never* send message 5's "why did you leave" with a guilt angle; the point is the answer, not the retention theater.
