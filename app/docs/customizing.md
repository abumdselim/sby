# Standby — Customizing the Widget

Two layers of customization: the **dashboard customizer** (per-site, no code)
and the **snippet options** (per-page, code).

## Dashboard customizer (site → Configure)

| Setting | What it does | Values |
|---|---|---|
| **Greeting** | First message shown when the panel opens | any text, ≤ 500 chars (empty = none) |
| **Accent color** | Launcher button, send button, links | hex color, default `#1B7CF7` |
| **Position** | Which corner the launcher sits in | bottom-right (default) / bottom-left |
| **Offline hours** | When the panel shows "We're away" instead of the composer | `HH:MM-HH:MM` **UTC** (e.g. `23:00-07:00`), empty = always on |
| **Domain** | Label shown on Telegram cards ("from pricing.yoursite.com") | free text |
| **Pause site** | Widget keeps loading but blocks new sessions | on / off |

Changes apply on the next widget load (no cache to clear; the bootstrap
response carries them). The customizer's live preview renders the real iframe,
so what you see is the exact build.

## Snippet options (per page)

The loader reads `window.STANDBY` before it draws anything:

```html
<script>
window.STANDBY = {
  siteKey:  "yoursitekey...",          // required — from the dashboard snippet
  baseUrl:  "https://try.standby.im", // required on your own site — your deployment's origin
  color:    "#1B7CF7",                 // optional override of the launcher color
  position: "bottom-left",             // optional override ("bottom-right" default)
  ariaLabel:"Chat with us"            // optional — the launcher's accessibility label
};
</script>
<script src="https://try.standby.im/widget.js" defer></script>
```

Page-level overrides win over the customizer — useful for a different corner
on a landing page or a campaign color during a sale, without touching the
site-wide config.

## Notes that save an hour

- **Offline hours are UTC.** `23:00-07:00` means 23:00–07:00 UTC. If your
  audience is elsewhere, convert first.
- **Host-site CSP:** the widget mounts an iframe from your deployment origin;
  if your site sends a strict `Content-Security-Policy`, `frame-src` (or
  `child-src`) must allow it. See [troubleshooting.md](troubleshooting.md).
- The panel is full-screen on screens ≤ 768 px wide, automatically.
- Preview looking stale after an edit? It renders live config — a hard
  refresh of the preview frame is all it takes (see [troubleshooting.md](troubleshooting.md)).
