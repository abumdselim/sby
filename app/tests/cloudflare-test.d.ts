// Ambient declaration for the pool-injected `cloudflare:test` module.
// Must stay a script file (no imports/exports) so the module declaration is
// global rather than an augmentation.
declare module 'cloudflare:test' {
  export function applyD1Migrations(
    db: D1Database,
    migrations: Array<{ name: string; queries: string[] }>,
    migrationsTableName?: string,
  ): Promise<void>;
}
