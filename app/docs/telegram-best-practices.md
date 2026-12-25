# Standby — Telegram Best Practices for Owners

The inbox is a normal Telegram chat, but a few habits make it work better.

## Replying

- **Reply under the card, always.** The notification card is the anchor that
  routes your answer to one exact visitor. A message typed flat into the chat
  is ignored — Standby will remind you rather than guess.
- **One card = one visitor.** If two customers wrote at the same time, each
  got their own notification; answer each under its own card.
- **Forwarded or deleted the card?** Standby can't match the reply and tells
  you. The visitor isn't lost — find them in the dashboard → Customers, open
  the session, and reply from there (same delivery path).

## Speed and pacing

- Telegram allows a bot to send **1 message per second per chat**. Standby
  queues behind that automatically; you never need to slow down.
- Owner replies during a Telegram outage queue in the outbox and deliver with
  exponential backoff for up to 24 hours — nothing is dropped silently.

## Notifications

- On your phone, keep this chat **muted-but-with-notifications** (bell icon →
  notifications) so customer messages surface without every group chat's noise.
- Pin the bot's chat — it's your support inbox now.
- The card shows the visitor's name (if they gave one) and the page they were
  on — context before you answer.

## Availability

- Set **offline hours** (site → Configure) so the widget says "We're away"
  instead of promising an instant answer you can't give overnight. Hours are
  UTC.
- **Pause site** during maintenance: the panel loads but new sessions stop —
  you won't collect messages you can't answer.

## Hygiene

- Deleting a visitor's messages in Telegram does **not** delete them from
  your dashboard (Telegram is a notification surface; D1 is the ledger).
- To forget a visitor entirely: dashboard → Customers → their sessions → the
  site's Delete removes everything with the site.
- Auto-delete settings in Telegram don't apply to what Standby stored — that's
  what makes transcripts auditable later.

## What Standby never does

- It never broadcasts a reply to more than one visitor (the anchor makes it
  structurally impossible).
- It never writes into groups — the shared bot works in your private chat
  only, so a customer can never end up visible to anyone else.
- It doesn't see your other Telegram chats — the bot only receives what you
  send to it, and only replies and /start matter.
