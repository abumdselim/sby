// Setup file: applies pending D1 migrations before tests run. Setup files run
// outside per-test-file storage isolation and may run multiple times;
// applyD1Migrations only applies migrations that haven't been applied yet,
// so calling it here is safe.
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';

// The TEST_MIGRATIONS binding crosses the worker boundary as a JSON-like
// structure; normalize to plain {name, queries} records so the validator
// (which checks field types strictly) accepts them.
const raw = env.TEST_MIGRATIONS as unknown;
const migrations = (Array.isArray(raw) ? raw : []).map((m: { name: unknown; queries: unknown }) => ({
  name: String((m as Record<string, unknown>).name),
  queries: ((m as Record<string, unknown>).queries as unknown[]).map((q) => String(q)),
}));
console.log('migrations read:', migrations.map((m) => m.name).join(', '));
await applyD1Migrations(env.DB, migrations);
