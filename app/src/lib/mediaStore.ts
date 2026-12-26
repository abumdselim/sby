// Standby — the media store (Pass 23): R2 is the store for ALL new media;
// KV remains a READ-ONLY fallback for media stored before this pass (Pass
// 17–22 objects live under `media:<id>` with a 90-day TTL and are never
// copied — they expire on their own schedule).
//
// Contract:
//   * Objects are PRIVATE. No public bucket, no r2.dev URL — bytes are
//     served only through the Worker's /api/media/:id, which keeps the
//     owner-scoped D1 check (media_assets row must exist), the sniffed
//     Content-Type, nosniff, sandbox CSP and HTTP Range support.
//   * Keys carry NO plan: `site/<site_id>/<yyyy>/<mm>/<media_id>` — plan
//     changes never require moving objects.
//   * Every store writes ONE media_assets D1 row (the ledger: retention,
//     accounting, serve check) and UPSERTs the per-site byte counter in the
//     SAME batch. Every prune deletes the D1 row FIRST, then the R2 object
//     (a reconcile sweep catches orphans).
//   * The storage budget (MEDIA_STORAGE_BUDGET_BYTES, 8 GB) is soft: at
//     100% only VIDEO uploads are refused (generic temporary error); photos
//     and every other kind keep working and the operator is alerted.

import { newId, nowIso } from './types';
import { MEDIA_TTL_SEC, clampDim, clampDur, mediaKey, sanitizeMediaName, type MediaKind, type MediaMeta } from './media';
import { MEDIA_STORAGE_BUDGET_BYTES } from './plan';

export interface StoredMediaRef {
  id: string;
  key: string | null; // R2 object key (null → legacy KV)
  storage: 'r2' | 'kv';
  mime: string;
  kind: MediaKind;
  w: number;
  h: number;
  name: string | null;
  dur: number | null;
}

/** Total media bytes Standby holds (SUM over the per-site counters — one
 *  small-table read per UPLOAD, never per message). */
export async function totalMediaBytes(env: { DB: D1Database }): Promise<number> {
  const r = await env.DB.prepare(`SELECT SUM(media_bytes) AS t FROM site_storage`).first<{ t: number | null }>();
  return r?.t ?? 0;
}

/** R2 object key for a new media object: site/<siteId>/<yyyy>/<mm>/<id>. */
export function r2KeyFor(siteId: string, id: string, nowMs: number = Date.now()): string {
  const d = new Date(nowMs);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `site/${siteId}/${yyyy}/${mm}/${id}`;
}

/**
 * Store media bytes: R2 (default) + the media_assets ledger row + the byte
 * counter, all durable before the caller proceeds. If no MEDIA_BUCKET
 * binding exists (a pre-deploy window), the bytes fall back to the legacy
 * KV path so an upload is never lost — the row still lands in D1 with
 * storage='kv' so the serve path and the pruner behave identically.
 */
export async function putMediaObject(
  env: { DB: D1Database; CACHE: KVNamespace; MEDIA_BUCKET?: R2Bucket },
  siteId: string,
  bytes: Uint8Array,
  mime: string,
  opts: { kind?: MediaKind; w?: number; h?: number; name?: string | null; dur?: number } = {},
): Promise<StoredMediaRef> {
  const id = newId();
  const kind: MediaKind = opts.kind ?? 'photo';
  const w = clampDim(opts.w ?? 0);
  const h = clampDim(opts.h ?? 0);
  const name = sanitizeMediaName(opts.name);
  const dur = kind === 'voice' || kind === 'video' ? clampDur(opts.dur ?? 0) : null;

  let storage: 'r2' | 'kv' = 'kv';
  let key: string | null = null;
  if (env.MEDIA_BUCKET) {
    key = r2KeyFor(siteId, id);
    await env.MEDIA_BUCKET.put(key, bytes, {
      customMetadata: {
        kind,
        mime,
        bytes: String(bytes.byteLength),
        site_id: siteId,
      },
    });
    storage = 'r2';
  } else {
    const meta: MediaMeta = { t: mime, w, h, k: kind, ...(name ? { n: name } : {}), ...(dur ? { d: dur } : {}) };
    await env.CACHE.put(mediaKey(id), bytes, { metadata: meta, expirationTtl: MEDIA_TTL_SEC });
  }

  // The ledger + the counter commit in ONE batch (commit-then-side-effect:
  // the object exists before the row that authorizes serving it).
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO media_assets (id, site_id, kind, mime, bytes, w, h, name, dur, storage, r2_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, siteId, kind, mime, bytes.byteLength, w || null, h || null, name, dur, storage, key, nowIso()),
    env.DB.prepare(
      `INSERT INTO site_storage (site_id, media_bytes) VALUES (?, ?)
       ON CONFLICT(site_id) DO UPDATE SET media_bytes = media_bytes + excluded.media_bytes`,
    ).bind(siteId, bytes.byteLength),
  ]);
  return { id, key, storage, mime, kind, w, h, name, dur };
}

/** The one read path: the media_assets ledger decides. R2 first, then the
 *  legacy KV fallback. No row + no KV object → null (caller 404s). */
export async function getMediaObject(
  env: { DB: D1Database; CACHE: KVNamespace; MEDIA_BUCKET?: R2Bucket },
  id: string,
): Promise<StoredMediaRef & { bytes: Uint8Array } | null> {
  const row = await env.DB.prepare(
    `SELECT id, site_id, kind, mime, w, h, name, dur, storage, r2_key FROM media_assets WHERE id = ?`,
  )
    .bind(id)
    .first<{ id: string; site_id: string; kind: MediaKind; mime: string; w: number | null; h: number | null; name: string | null; dur: number | null; storage: string; r2_key: string | null }>();
  if (row) {
    if (row.storage === 'r2' && row.r2_key && env.MEDIA_BUCKET) {
      const obj = await env.MEDIA_BUCKET.get(row.r2_key);
      if (obj) {
        return {
          id, key: row.r2_key, storage: 'r2', mime: row.mime, kind: row.kind,
          w: row.w ?? 0, h: row.h ?? 0, name: row.name, dur: row.dur,
          bytes: new Uint8Array(await obj.arrayBuffer()),
        };
      }
      // R2 miss (orphan caught by the reconcile sweep): fall through to KV,
      // then 404 — never serve bytes the ledger does not vouch for.
      return null;
    }
    if (row.storage === 'kv') {
      const got = await env.CACHE.getWithMetadata<MediaMeta>(mediaKey(id), 'arrayBuffer');
      if (got.value) {
        return {
          id, key: null, storage: 'kv', mime: row.mime, kind: row.kind,
          w: row.w ?? 0, h: row.h ?? 0, name: row.name, dur: row.dur,
          bytes: new Uint8Array(got.value),
        };
      }
      return null; // expired KV object — 404, the widget degrades to text
    }
    return null;
  }

  // Legacy Pass 17–22 media: no ledger row (the table did not exist when it
  // was stored) — the KV object IS the record until its TTL expires it.
  const got = await env.CACHE.getWithMetadata<MediaMeta>(mediaKey(id), 'arrayBuffer');
  if (!got.value || !got.metadata) return null;
  const meta = got.metadata;
  return {
    id, key: null, storage: 'kv', mime: meta.t ?? 'application/octet-stream',
    kind: meta.k ?? 'photo', w: meta.w ?? 0, h: meta.h ?? 0,
    name: meta.n ?? null, dur: meta.d ?? null,
    bytes: new Uint8Array(got.value),
  };
}

/** Range variant of getMediaObject for <video>/<audio> seeking: returns the
 *  requested byte window + the full object size (Content-Range needs both).
 *  start may be negative (suffix range, RFC 7233) — R2 supports it natively. */
export async function getMediaObjectRange(
  env: { DB: D1Database; CACHE: KVNamespace; MEDIA_BUCKET?: R2Bucket },
  id: string,
  start: number,
  end?: number,
): Promise<{ ref: StoredMediaRef; bytes: Uint8Array; size: number } | null> {
  const row = await env.DB.prepare(
    `SELECT id, site_id, kind, mime, w, h, name, dur, storage, r2_key, bytes FROM media_assets WHERE id = ?`,
  )
    .bind(id)
    .first<{ id: string; site_id: string; kind: MediaKind; mime: string; w: number | null; h: number | null; name: string | null; dur: number | null; storage: string; r2_key: string | null; bytes: number }>();
  if (row && row.storage === 'r2' && row.r2_key && env.MEDIA_BUCKET) {
    const obj = await env.MEDIA_BUCKET.get(row.r2_key, { range: { offset: start, length: end !== undefined ? end - start + 1 : undefined } });
    if (obj) {
      const bytes = new Uint8Array(await obj.arrayBuffer());
      return {
        ref: { id, key: row.r2_key, storage: 'r2', mime: row.mime, kind: row.kind, w: row.w ?? 0, h: row.h ?? 0, name: row.name, dur: row.dur },
        bytes,
        size: row.bytes,
      };
    }
    return null;
  }
  // KV fallback (and legacy): fetch whole object, slice in memory.
  const full = await getMediaObject(env, id);
  if (!full) return null;
  const s = start < 0 ? full.bytes.byteLength + start : start;
  const e = end !== undefined ? end : full.bytes.byteLength - 1;
  return { ref: full, bytes: full.bytes.slice(s, e + 1), size: full.bytes.byteLength };
}

/** Delete one media asset: the D1 row + counter decrement commit FIRST,
 *  then the R2 object goes (R2 deletes are free; a crash between the two
 *  leaves an orphan the weekly reconcile sweep removes). */
export async function deleteMediaAsset(
  env: { DB: D1Database; CACHE: KVNamespace; MEDIA_BUCKET?: R2Bucket },
  row: { id: string; site_id: string; storage: string; r2_key: string | null; bytes: number },
): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM media_assets WHERE id = ?`).bind(row.id),
    env.DB.prepare(
      `UPDATE site_storage SET media_bytes = MAX(0, media_bytes - ?) WHERE site_id = ?`,
    ).bind(row.bytes, row.site_id),
  ]);
  if (row.storage === 'r2' && row.r2_key && env.MEDIA_BUCKET) {
    await env.MEDIA_BUCKET.delete(row.r2_key);
  }
}

// ---- storage-budget alerts (D4) -------------------------------------------

/** Check the global byte total against the budget and alert the operator
 *  ONCE per threshold (70% / 90% / 100%). The once-flag lives in KV under
 *  `ops:storage-alert` (≤3 writes per budget epoch — KV stays cheap). Ops
 *  chat = OPERATOR_CHAT_ID when set; else the alert is logged AND surfaced
 *  as a field on /admin/api/report (storage_bytes / storage_budget). */
export async function checkStorageBudget(
  env: { DB: D1Database; CACHE: KVNamespace; OPERATOR_CHAT_ID?: string; AUTH_BOT_TOKEN: string },
): Promise<{ total: number; budget: number; level: 'ok' | '70' | '90' | '100' }> {
  const total = await totalMediaBytes(env);
  const budget = MEDIA_STORAGE_BUDGET_BYTES;
  const pct = (total / budget) * 100;
  const level: 'ok' | '70' | '90' | '100' = pct >= 100 ? '100' : pct >= 90 ? '90' : pct >= 70 ? '70' : 'ok';
  if (level === 'ok') return { total, budget, level };

  const current = (await env.CACHE.get<string>('ops:storage-alert')) ?? 'ok';
  const rank: Record<string, number> = { ok: 0, '70': 1, '90': 2, '100': 3 };
  if ((rank[current] ?? 0) >= (rank[level] ?? 0)) return { total, budget, level };

  await env.CACHE.put('ops:storage-alert', level);
  const msg =
    `⚠️ Standby media storage at ${Math.round(pct)}% — ${fmtBytes(total)} of the ${fmtBytes(budget)} budget.\n` +
    (level === '100'
      ? 'Video uploads are refused until the budget is raised (photos still work). Raise MEDIA_STORAGE_BUDGET_BYTES or prune.'
      : 'R2 free tier covers 10 GB — check the biggest sites and raise the budget before video is affected.');
  const opChat = env.OPERATOR_CHAT_ID ? Number(env.OPERATOR_CHAT_ID) : null;
  if (opChat) {
    await fetch(`https://api.telegram.org/bot${env.AUTH_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: opChat, text: msg }),
    }).catch(() => undefined);
  } else {
    console.log(JSON.stringify({ route: 'ops_storage_alert', level, total, budget }));
  }
  return { total, budget, level };
}

function fmtBytes(n: number): string {
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${n} B`;
}
