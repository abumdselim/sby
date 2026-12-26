// Types for the Cloudflare Vitest integration: the pool injects SELF/env via
// `cloudflare:workers` (the modern replacement for the deprecated
// `cloudflare:test` module). Cloudflare.Env is generated from wrangler.jsonc.
// (The `cloudflare:test` module declaration lives in tests/cloudflare-test.d.ts.)
declare module 'cloudflare:workers' {
  export const SELF: { fetch(input: RequestInfo, init?: RequestInit): Promise<Response> };
  export const env: Cloudflare.Env;
}

declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
      CACHE: KVNamespace;
      MEDIA_BUCKET: R2Bucket; // Pass 23 — miniflare simulates R2 from wrangler.jsonc
      SESSION_ROOM: DurableObjectNamespace;
      IP_GUARD: DurableObjectNamespace;
      ASSETS: Fetcher;
      MASTER_SECRET: string;
      IP_PEPPER: string;
      AUTH_BOT_TOKEN: string;
      SHARED_WEBHOOK_SECRET: string;
      PAYMENT_WEBHOOK_SECRET: string;
      WORKER_HOST?: string;
      PREMIUM_CHECKOUT_URL?: string;
      PREMIUM_PRICE_LABEL?: string;
      BKASH_NUMBER?: string;
      BKASH_TYPE?: string;
      OPERATOR_CHAT_ID?: string;
      TEST_MIGRATIONS: Array<{ name: string; queries: string[] }>;
    }
  }
}

export {};
