// Standby — API keys for AI agents (Pass 18). Format: `sbk_` + 64 hex
// (256 bits from crypto.getRandomValues). D1 never sees the plaintext:
// we store HMAC-SHA256(MASTER_SECRET, 'apikey:<key>') and a display prefix.
// Possession of the key = authorization to act on that ONE account's site
// (same capability rule as site keys and user ids).

export const API_KEY_RE = /^sbk_[0-9a-f]{64}$/;

export async function newApiKey(): Promise<string> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `sbk_${hex}`;
}

export async function hashApiKey(masterSecret: string, key: string): Promise<string> {
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey('raw', enc.encode(masterSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(`apikey:${key}`));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function keyPrefix(key: string): string {
  return key.slice(0, 14);
}
