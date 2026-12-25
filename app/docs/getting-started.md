# Standby — Getting Started (site owners)

You will be live in about a minute. No Telegram bot to create, no token to paste.

## 1. Sign in

Open the dashboard and enter your Telegram `@handle`. Standby sends you a
sign-in link in Telegram — press **Start** on the bot when it first talks to
you (one-time, required so it's allowed to DM you), then the link opens your
dashboard.

## 2. Add your site

Dashboard → **New site** → paste your domain → leave the token field
**empty** (that's the default: our bot serves you) → Continue. Copy the
setup link, open it in Telegram, press **Start**. Your site now says
**connected** — every visitor message lands in that chat.

## 3. Put the widget on your site

The dashboard shows a snippet like this. Paste it just before `</body>` on
every page you want chat on:

```html
<script>window.STANDBY={siteKey:"yoursitekey...",baseUrl:"https://try.standby.im"};</script>
<script src="https://try.standby.im/widget.js" defer></script>
```

If you use a site builder (WordPress, Shopify, Carrd…), use its
"custom code / footer scripts" field — anywhere that accepts HTML.

## 4. Answer visitors

Visitor messages arrive as cards in Telegram. **Reply directly under a card**
— that's how Standby knows which visitor to send it to (a message typed into
the chat without replying under a card goes nowhere, on purpose). Your reply
appears in the visitor's browser in under a second while their tab is open.

## What you and your visitors get

- Visitors need **nothing** — no accounts, no Telegram, no apps. It's a normal
  website chat to them.
- You keep history: the dashboard lists every visitor, session, and
  transcript, exportable as CSV.
- Offline hours (UTC), greeting, and colors are yours to set — see
  [customizing.md](customizing.md).
- Rate limits keep it friendly: 10 messages/minute per visitor, 3 in the
  first half-minute of a session, 30/minute per network.

## Next

- [Customizing](customizing.md) — colors, greeting, position, offline hours
- [Telegram best practices](telegram-best-practices.md) — answering well
- [Troubleshooting](troubleshooting.md) — when something doesn't arrive
