// Standby — vitest config using @cloudflare/vitest-plugin (the renamed
// vitest-pool-workers). Tests run inside the Workers runtime with real
// D1/DO/KV bindings via Miniflare; wrangler.jsonc supplies the topology,
// and D1 migrations are read here and applied in a setup file.
import path from 'node:path';
import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';

export default defineConfig(async () => {
  const migrationsPath = path.join(import.meta.dirname, 'migrations');
  const migrations = await readD1Migrations(migrationsPath);

  return {
    test: {
      include: ['tests/**/*.test.ts'],
      setupFiles: ['./tests/apply-migrations.ts'],
      // Pass 24 (test stability): the in-Workers suite runs many files in
      // parallel against Miniflare — two loop-heavy tests (T5's 43-request
      // rate-limit burst, PF2's 21 photo uploads) regularly exceed the 5 s
      // default under full-suite load while passing in isolation. A 30 s
      // ceiling keeps them green in every run; NO assertion was touched.
      testTimeout: 30_000,
      hookTimeout: 30_000,
    },
    plugins: [
      cloudflareTest({
        main: 'src/index.ts',
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          bindings: {
            // test-only bindings; wrangler.jsonc provides DB/KV/DOs
            TEST_MIGRATIONS: migrations,
            MASTER_SECRET: 'test-master-secret',
            IP_PEPPER: 'test-ip-pepper',
            AUTH_BOT_TOKEN: '123456:TEST-AUTH-BOT-TOKEN',
            SHARED_WEBHOOK_SECRET: 'test-shared-secret',
            PAYMENT_WEBHOOK_SECRET: 'test-pay-secret',
            // Pass 11: checkout config defaults — the unset/non-HTTPS cases
            // are covered by mutating these bindings inside the tests.
            PREMIUM_CHECKOUT_URL: 'https://buy.example.com/standby-premium',
            PREMIUM_PRICE_LABEL: '$5 / month',
            // Pass 21: manual bKash defaults — strings, mirroring production
            // (wrangler vars are always strings); unset cases mutate these.
            BKASH_NUMBER: '01712345678',
            BKASH_TYPE: 'personal',
            OPERATOR_CHAT_ID: '700000001',
          },
        },
      }),
    ],
  };
});
