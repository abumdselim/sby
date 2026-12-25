// Seal a secret with the EXACT same webcrypto path as the Worker runtime
// (src/lib/crypto.ts): HKDF-SHA256 -> AES-GCM, output "v1.<iv>.<ct>".
// Usage: node scripts/seal.mjs <MASTER_SECRET> <PLAINTEXT>
const enc = new TextEncoder();

async function deriveKey(masterSecret) {
  const master = await crypto.subtle.importKey('raw', enc.encode(masterSecret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode('standby:bot-token:v1') },
    master,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
}

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));

const [master, plaintext] = process.argv.slice(2);
const key = await deriveKey(master);
const iv = crypto.getRandomValues(new Uint8Array(12));
const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plaintext));
console.log(`v1.${b64(iv.buffer)}.${b64(ct)}`);
