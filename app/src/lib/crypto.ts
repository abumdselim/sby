// Standby — secret hygiene: AES-GCM envelope for bot tokens at rest.
// Key derived from env.MASTER_SECRET via HKDF-SHA256. Plaintext tokens exist
// only inside this module's decrypt path and are never logged or echoed.

const HKDF_INFO = new TextEncoder().encode('standby:bot-token:v1');

async function deriveKey(masterSecret: string): Promise<CryptoKey> {
  const master = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(masterSecret),
    'HKDF',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: HKDF_INFO },
    master,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

const b64 = {
  enc: (buf: ArrayBuffer): string => btoa(String.fromCharCode(...new Uint8Array(buf))),
  dec: (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)),
};

/** Encrypt a secret into a `v1.<iv>.<ct>` envelope string (safe for D1 TEXT). */
export async function sealSecret(masterSecret: string, plaintext: string): Promise<string> {
  const key = await deriveKey(masterSecret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(plaintext),
  );
  return `v1.${b64.enc(iv.buffer as ArrayBuffer)}.${b64.enc(ct)}`;
}

/** Decrypt a `v1.<iv>.<ct>` envelope. Throws on tamper (GCM auth tag). */
export async function openSecret(masterSecret: string, envelope: string): Promise<string> {
  const parts = envelope.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') throw new Error('bad envelope');
  const iv = b64.dec(parts[1]!);
  const ct = b64.dec(parts[2]!);
  const key = await deriveKey(masterSecret);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return new TextDecoder().decode(pt);
}

/** Token preview for UIs: first 6 + last 4, middle redacted. */
export function redactToken(token: string): string {
  if (token.length <= 12) return '****';
  return `${token.slice(0, 6)}…${token.slice(-4)}`;
}

// ---- HMAC helpers (cookie signing, IP hashing) ----

async function hmacKeyHex(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

export async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await hmacKeyHex(secret);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(sig), (x) => x.toString(16).padStart(2, '0')).join('');
}

/** Constant-time string compare (webhook secrets, cookie sigs). */
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  if (a.length !== b.length) return false;
  const ka = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(a),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sa = await crypto.subtle.sign('HMAC', ka, new Uint8Array(0));
  const kb = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(b),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sb = await crypto.subtle.sign('HMAC', kb, new Uint8Array(0));
  // Compare via HMAC tags so the compare cost does not depend on content.
  const ua = new Uint8Array(sa);
  const ub = new Uint8Array(sb);
  let diff = 0;
  for (let i = 0; i < ua.length; i++) diff |= ua[i]! ^ ub[i]!;
  return diff === 0;
}

// ---- Password hashing (account/Mini App login) ----
// PBKDF2-SHA256. Logins are rare and IP-rate-limited; the iteration count is
// the security/cpu-budget tradeoff for the Workers free tier.

const PBKDF2_ITERATIONS = 100_000;

function toHex(buf: ArrayBuffer | Uint8Array): string {
  return Array.from(buf instanceof Uint8Array ? buf : new Uint8Array(buf), (x) => x.toString(16).padStart(2, '0')).join('');
}

/** Hash a password into `pbkdf2$<iters>$<salt-hex>$<hash-hex>` (D1 TEXT). */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITERATIONS },
    keyMaterial,
    256,
  );
  return `pbkdf2$${PBKDF2_ITERATIONS}$${toHex(salt)}$${toHex(bits)}`;
}

/** Constant-time password check against a stored pbkdf2$… string. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number(parts[1]);
  if (!iterations || iterations > 1_000_000) return false;
  const salt = Uint8Array.from((parts[2]!.match(/../g) ?? []).map((h) => parseInt(h, 16)));
  const expected = parts[3]!;
  if (salt.length !== 16) return false;
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    keyMaterial,
    256,
  );
  return timingSafeEqual(toHex(bits), expected);
}

/**
 * Per-site IP hash: HMAC-SHA256(pepper, ip) first 16 hex — HMAC, not bare
 * SHA-256, so a leaked digest doesn't allow global linkability. Raw IPs are
 * never stored anywhere.
 */
export async function ipHash(pepper: string, ip: string): Promise<string> {
  return (await hmacHex(pepper, `ip:${ip}`)).slice(0, 16);
}
