#!/usr/bin/env python3
"""Seed the live demo site on standby-core and register its Telegram webhook.

Run from app/: python3 scripts/seed.py <BOT_TOKEN>
  - generates site_key + start_token + webhook secret
  - seals the bot token with the same HKDF/AES-GCM scheme as the Worker
    (MASTER_SECRET fetched from the last `wrangler secret put` is NOT
    available to us; instead the operator passes it as env MASTER_SECRET)
  - inserts the sites + site_configs rows via `wrangler d1 execute --remote`
  - calls setWebhook with the secret + drop_pending_updates

Outputs the embed snippet and the /start claim deep link.
"""
import base64
import hashlib
import json
import hmac
import os
import secrets
import string
import subprocess
import sys
import urllib.request

BOT_TOKEN = sys.argv[1] if len(sys.argv) > 1 else None
MASTER = os.environ.get("MASTER_SECRET") or sys.argv[2] if len(sys.argv) > 2 else None
WORKER_HOST = "https://try.standby.im"

if not BOT_TOKEN or not MASTER:
    print("usage: MASTER_SECRET=... python3 scripts/seed.py <BOT_TOKEN>")
    sys.exit(1)

ALPHABET = string.ascii_letters + string.digits + "_"
site_key = "".join(secrets.choice(ALPHABET) for _ in range(26))
start_token = "".join(secrets.choice(ALPHABET) for _ in range(26))
webhook_secret = secrets.token_hex(24)
site_id = hashlib.sha256(secrets.token_bytes(16)).hexdigest()[:32]
now = "datetime('now')"

# ---- AES-GCM envelope identical to src/lib/crypto.ts ----
# HKDF-SHA256 in Node webcrypto (same runtime primitives as the Worker);
# plain-python HKDF would risk subtle divergence from workerd's HKDF.
res = subprocess.run(
    ["node", "scripts/seal.mjs", MASTER, BOT_TOKEN],
    capture_output=True, text=True, check=True,
)
envelope = res.stdout.strip()
print("envelope ok:", envelope.startswith("v1."))

# ---- D1 insert via wrangler ----
sql = f"""
INSERT INTO sites (id, site_key, domain, telegram_bot_token, webhook_secret, start_token, start_token_expires_at, is_active, created_at)
VALUES ('{site_id}', '{site_key}', 'try.standby.im', '{envelope}', '{webhook_secret}', '{start_token}', datetime('now', '+15 minutes'), 1, datetime('now'));
INSERT INTO site_configs (site_id, greeting, accent_color, position, offline_hours, is_active)
VALUES ('{site_id}', 'Hi! How can we help?', '#1B7CF7', 'bottom-right', NULL, 1);
"""
subprocess.run(
    ["npx", "wrangler", "d1", "execute", "standby-db", "--remote", "--command", sql],
    check=True,
)
print("seeded site:", site_key)

# ---- setWebhook ----
payload = json.dumps({
    "url": f"{WORKER_HOST}/api/telegram-webhook/{site_key}",
    "secret_token": webhook_secret,
    "allowed_updates": ["message"],
    "drop_pending_updates": True,
    "max_connections": 40,
}).encode()
req = urllib.request.Request(
    f"https://api.telegram.org/bot{BOT_TOKEN}/setWebhook",
    data=payload, headers={"content-type": "application/json"},
)
print("setWebhook:", urllib.request.urlopen(req, timeout=15).read().decode())

info = json.loads(
    urllib.request.urlopen(
        f"https://api.telegram.org/bot{BOT_TOKEN}/getMe", timeout=15
    ).read().decode()
)
bot = info["result"]["username"]

print(json.dumps({
    "site_key": site_key,
    "bot": f"@{bot}",
    "start_link": f"https://t.me/{bot}?start={start_token}",
    "snippet": f'<script>window.STANDBY={{siteKey:"{site_key}",baseUrl:"{WORKER_HOST}"}};</script>\n<script src="{WORKER_HOST}/widget.js" defer></script>',
}, indent=2))
