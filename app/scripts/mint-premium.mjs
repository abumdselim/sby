#!/usr/bin/env node
// Mint Premium upgrade codes for Standby (operator tool).
//
//   node scripts/mint-premium.mjs 3 --note "invoice 1042"
//   → prints the codes and the SQL, inserts nothing
//
//   node scripts/mint-premium.mjs 3 --note "invoice 1042" --remote
//   → also inserts them into the production D1 (standby-db) through
//     `wrangler d1 execute --remote`
//
// Codes use the same lookalike-free alphabet as user ids (`pm-…`) and are
// unguessable, so possession = authorization. The owner redeems one in the
// Mini App (Team tab); the code is consumed once and recorded against the
// business (`premium_codes.redeemed_by`). Revoking: set `revoked_at` on the row.
// A payment provider can later call this same insert automatically.

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '..');

const args = process.argv.slice(2);
const remote = args.includes('--remote');
const countArg = Number(args.find((a) => /^\d+$/.test(a)) ?? 3);
const count = Math.max(1, Math.min(100, Number.isFinite(countArg) ? countArg : 3));
const noteIdx = args.indexOf('--note');
const note = noteIdx >= 0 ? (args[noteIdx + 1] ?? '').slice(0, 120) : '';

const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
const newCode = () =>
  'pm-' + Array.from(randomBytes(9), (b) => alphabet[b % alphabet.length]).join('');

const codes = Array.from({ length: count }, newCode);
const now = new Date().toISOString();
const noteSql = note ? `'${note.replace(/'/g, "''")}'` : 'NULL';
const values = codes.map((c) => `('${c}', ${noteSql}, '${now}')`).join(',\n  ');
const sql = `INSERT INTO premium_codes (code, note, created_at) VALUES\n  ${values};`;

console.log(`Premium codes (${count}):`);
for (const c of codes) console.log(`  ${c}`);

if (!remote) {
  console.log('\nDry run — re-run with --remote to insert:\n');
  console.log(sql);
  process.exit(0);
}

console.log('\nInserting into standby-db (--remote)…');
const r = spawnSync('npx', ['wrangler', 'd1', 'execute', 'standby-db', '--remote', '--command', sql], {
  cwd: appDir,
  stdio: 'inherit',
});
process.exit(r.status ?? 1);
