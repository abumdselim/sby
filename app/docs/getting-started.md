# Standby — Getting Started (site owners)

You will be live in about a minute. No Telegram bot to create, no token to paste.

## 1. Register your business

Open **Create account** on the site (`/register/`). Enter your business
name, upload your logo, set a password — you'll get your **user ID**
(looks like `sb-k7m2xq9vz`). Keep it: it connects Telegram and signs you
into the dashboard.

## 2. Connect Telegram

Open the bot from the confirmation page (or t.me/standbyimbot) and **send
your user ID**. The bot replies with your logo and a welcome — your
business is now connected, and the **📊 Open dashboard** button (plus the
chat's ☰ menu) opens your Mini App. Sign in there with the user ID and
your password.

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
