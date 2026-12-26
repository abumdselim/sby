# Standby — Engineering Documentation + Working App

**Standby** is a website chat widget whose inbox is Telegram: a visitor clicks a
button on any site, the site owner gets the message in Telegram instantly, and a
reply sent under that message routes back to that exact visitor's chat window.

This repo contains the full documentation set **and the built product**:

- **`app/` — the application**: one Cloudflare Worker (D1 + KV + 2 Durable
  Object classes + static assets) implementing the widget, visitor API,
  Telegram reply router, outbox, hosted registration (`/register/` → user ID
  → Mini App dashboard), team answering (premium), self-serve password reset,
  and premium self-serve: prepaid codes, a payment-provider webhook (auto
  upgrade), and the `/premium/` checkout page (Pass 11 — set
  `PREMIUM_CHECKOUT_URL` and the Buy button goes live), plus the Pass 22–23
  plan tiers — Free (100 visitor messages/day + compressed photos, 15-day
  history; over-quota messages stored + flagged, never lost) vs Premium
  (unlimited under fair use, full-quality photos, voice/file/video ≤8 MB,
  365-day history, the monthly Telegram report with CSV + HTML exports,
  media on private R2). Deployed live at **https://standby.im** (also served
  at https://standby.im — the `try.` subdomain remains a permanent alias of the same Worker; register:
  `/register/`, Mini App: `/mini/`, premium: `/premium/`, privacy:
  `/privacy/`, live widget demo: `/demo/`, legacy dashboard: `/admin/`).
  Build log:
  `app/WORKLOG.md`; runbook: `app/docs/troubleshooting.md`; launch plan:
  `app/docs/launch-runbook.md`.
- The folders below are the documentation it was built from.

## Folder Map

| Path | Document | What it is |
|---|---|---|
| `app/` | the Cloudflare Worker app | The product itself — see `app/README.md` |
| `00_Research/` | `Standby_প্রোডাক্ট_গবেষণা_রিপোর্ট.docx` / `.pdf` | Product research report: market gap, competitors (tawk.to, Intergram, Crisp), pricing landscape, and the free-tier capacity model (Bengali) |
| `01_Build_Guide/` | `Standby_Build_Guide_and_Work_Plan.docx` / `.pdf` | The build manual: architecture overview, 42-day six-phase work plan, Telegram operations playbook, and the AI prompt series P0–P7 embedded as chapters |
| `04_Prompt_Series/` | `Standby_AI_Prompt_Series.md` | The eight production-grade, copy-paste AI coding prompts (P0–P7) in pure markdown for feeding to Claude Code / Cursor |
| `02_System_Design/` | `Standby_System_Design_Document.docx` / `.pdf` | The engineering blueprint (SDD): edge topology, request lifecycles, complete D1 schema, Telegram subsystem, reliability (D1 outbox), threat model, performance budgets, test matrix, decision log |
| `03_Visual_Design/` | `Standby_Visual_Design.pptx` / `.pdf` | The visual design deck: 25 slides covering the widget (launcher, chat window, all states), the dashboard (conversations, customers, wizard, customizer), the Telegram inbox experience, and the brand system |
| `assets/` | `*.png` | All diagrams referenced by the documents: edge topology, message pipeline, outbox state machine, architecture, message flow, build sequence |

## Reading Order

1. **Research report** — why this product exists and the numbers behind it.
2. **System Design Document** — *how* it is engineered: every mechanism with its
   rationale, failure modes, and tests. This is the document a reviewer or an AI
   coding assistant should be able to build from, alone.
3. **Build Guide & Work Plan** — *what to do and when*: the 42-day schedule with
   exit criteria, plus the Telegram operating manual for owners.
4. **AI Prompt Series** — the compressed execution path: paste P0→P7 in order
   into a coding assistant to turn the SDD into a running system.
5. **Visual Design Deck** — what the three surfaces (widget, dashboard, Telegram)
   will look like, frozen before the build starts.

## The Three Defining Engineering Decisions

- **Routing invariant (R1):** one visitor message = one Telegram notification =
  one stored `telegram_message_id`; replies route only by the anchor they reply
  to. The broadcast-reply bug (famous in this category) is structurally
  impossible, not merely guarded against.
- **Commit-then-side-effect:** every message is durable in D1 before Telegram is
  called; a D1 outbox with exponential backoff reconciles failures for 24 h. A
  crash or a Telegram outage never loses a customer message.
- **Multi-tenancy from the first schema:** every row keys to a site, every admin
  query is owner-scoped in code, and a two-tenant isolation test is a launch
  gate — so the hosted SaaS posture is an ops flip, not a rewrite.

## Platform Summary

- One Cloudflare Worker (`standby-core`) on a single production host, the
  apex `standby.im` (the `try.` subdomain and `www.` are permanent aliases of
  the same Worker; the blueprint's separate `chat.` / `dashboard.` hostnames
  are intentionally not deployed — one host keeps cookies, CSP and the asset
  surface simple, and visitors' privacy does not depend on hostname splits).
- Storage: D1 (source of truth), KV (read cache only), Durable Objects
  (WebSocket hibernation + rate counters).
- Telegram Bot API is the only external dependency.
- Runs entirely on the Cloudflare free tier at target scale. Capacity is
  **measured, not modeled**: the synthetic load test (`app/tests/load.test.ts`)
  runs the real handlers against real D1 and audits the live schema —
  **10 rows_written per visitor message, 21 per full round-trip**, so the
  D1 free-tier cap of 100k rows_written/day buys **~4,700 round-trips/day
  (~10,000 visitor messages/day); your workload varies**.

---
Generated December 2026 · Standby Engineering Series v2.2 (v2.1 + the shipped passes — hosted accounts, team answering, Mini App, self-serve accounts, premium checkout; see `app/WORKLOG.md`)
