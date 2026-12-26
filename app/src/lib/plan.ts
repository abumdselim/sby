// Standby — the ONE plan resolver (Pass 22: Free vs Premium plan tiers).
//
// Free: 100 visitor messages/day, text only (no photo/voice/file/video).
// Premium: all media kinds incl. video; no visible message limit — a
// fair-use cap of 2,000 visitor messages/day per business is enforced
// internally and is NEVER printed as a number on the landing page (only the
// fair-use footnote mentions it).
//
// Contract:
//   * plan comes from accounts.plan via accounts.site_id — the accounts_site
//     index (0008) makes it an indexed lookup on every use.
//   * a site with NO account row (legacy wizard sites claimed with
//     /start <site_key>) is 'free' — that is exactly what the demo needed
//     before this pass, and wizard sites have never had media or teams.
//   * owner_quotas.messages_per_day (0003, schema default 1000) is now an
//     OPERATOR override only: a row carrying an explicit non-default value
//     wins over the plan-derived limit. The handler no longer upserts the
//     row on the message path — the INSERT OR IGNORE that used to run there
//     is gone with the old ownerQuotaFor.

import type { Env, SiteRow } from './types';

export const FREE_DAILY_MESSAGES = 100;
export const PREMIUM_DAILY_MESSAGES = 2000; // fair-use cap, internal only

// Pass 23 — photos on Free, plan-based retention, monthly reports.
export const FREE_DAILY_PHOTOS = 20; // per site per UTC day, inside the 100 — abuse/storage guard
export const FREE_PHOTO_MAX_BYTES = 1_000_000; // Free photo cap (widget compresses to this)
export const FREE_RETENTION_DAYS = 15; // chat + lead history
export const FREE_PHOTO_RETENTION_DAYS = 7; // photo history on Free
export const PREMIUM_RETENTION_DAYS = 365;
export const DOWNGRADE_GRACE_DAYS = 14; // Premium windows kept this long after a downgrade
export const MEDIA_STORAGE_BUDGET_BYTES = 8 * 1024 * 1024 * 1024; // 8 GB default (R2 free tier is 10 GB)

/** The schema default from 0003 — a row at this value is "no override". */
const QUOTA_DEFAULT = 1000;

export type Plan = 'free' | 'premium';

/** The per-plan feature map (Pass 23): what a site's visitors can send, how
 *  long Standby keeps it, and whether the monthly report runs. One map, one
 *  resolver — never a fork of this logic anywhere else. */
export interface PlanFeatures {
  photo: boolean;
  voice: boolean;
  file: boolean;
  video: boolean;
  retentionDays: number;
  photoRetentionDays: number;
  monthlyReport: boolean;
}

const FREE_FEATURES: PlanFeatures = {
  photo: true,
  voice: false,
  file: false,
  video: false,
  retentionDays: FREE_RETENTION_DAYS,
  photoRetentionDays: FREE_PHOTO_RETENTION_DAYS,
  monthlyReport: false,
};

const PREMIUM_FEATURES: PlanFeatures = {
  photo: true,
  voice: true,
  file: true,
  video: true,
  retentionDays: PREMIUM_RETENTION_DAYS,
  photoRetentionDays: PREMIUM_RETENTION_DAYS,
  monthlyReport: true,
};

/** The one place a site's plan is resolved. Every plan check goes through
 *  this — no duplicated plan SQL anywhere else. */
export async function planForSite(env: Env, siteId: string): Promise<Plan> {
  const r = await env.DB.prepare(`SELECT plan FROM accounts WHERE site_id = ?`)
    .bind(siteId)
    .first<{ plan: Plan }>();
  return r?.plan ?? 'free'; // no account row (wizard site) = free
}

/** Plan-derived daily visitor-message limit, with the operator override:
 *  an owner_quotas row whose messages_per_day differs from the 0003 default
 *  (1000) wins. Owner replies never count toward this limit — only
 *  role='visitor' rows do (enforced by the counting query). */
export async function dailyLimitFor(env: Env, site: SiteRow): Promise<{ plan: Plan; limit: number }> {
  const plan = await planForSite(env, site.id);
  let limit = plan === 'premium' ? PREMIUM_DAILY_MESSAGES : FREE_DAILY_MESSAGES;
  if (site.owner_telegram_user_id !== null) {
    const q = await env.DB.prepare(
      `SELECT messages_per_day FROM owner_quotas WHERE telegram_user_id = ?`,
    )
      .bind(site.owner_telegram_user_id)
      .first<{ messages_per_day: number }>();
    if (q && q.messages_per_day !== QUOTA_DEFAULT) limit = q.messages_per_day;
  }
  return { plan, limit };
}

/** The 80% warning threshold (Free plan only): message 80 of 100. With an
 *  operator override the threshold scales, so the warning stays honest. */
export function warnThreshold(limit: number, plan: Plan): number | null {
  if (plan !== 'free') return null; // premium never sees a visible limit
  return Math.floor((limit * 80) / 100);
}

/** The per-plan feature map. Uses the SAME indexed accounts lookup as
 *  planForSite (one query resolves plan + plan_changed_at + previous_plan). */
export async function featuresForSite(env: Env, siteId: string): Promise<PlanFeatures> {
  const r = await env.DB.prepare(
    `SELECT plan, plan_changed_at, previous_plan FROM accounts WHERE site_id = ?`,
  )
    .bind(siteId)
    .first<{ plan: Plan; plan_changed_at: string | null; previous_plan: string | null }>();
  if (!r) return FREE_FEATURES; // no account row (wizard site) = free
  if (r.plan === 'premium') return PREMIUM_FEATURES;
  // Downgrade grace: a premium→free flip keeps the Premium RETENTION windows
  // (365 days) until the 14-day grace ends — but the monthly report (and the
  // other premium features) stop at the flip. (This replaces Pass 22's "old
  // media stays viewable forever after downgrade" rule.)
  if (r.previous_plan === 'premium' && r.plan_changed_at) {
    const elapsedDays = (Date.now() - Date.parse(r.plan_changed_at)) / 86_400_000;
    if (elapsedDays < DOWNGRADE_GRACE_DAYS) return { ...PREMIUM_FEATURES, monthlyReport: false };
  }
  return FREE_FEATURES;
}

/** Retention cutoffs (ISO strings) for a site, grace-aware. Anything with a
 *  created_at strictly OLDER than the cutoff is pruned. */
export function retentionCutoffs(f: PlanFeatures, nowMs: number = Date.now()): { chats: string; media: string; photos: string } {
  return {
    chats: new Date(nowMs - f.retentionDays * 86_400_000).toISOString(),
    media: new Date(nowMs - f.retentionDays * 86_400_000).toISOString(),
    photos: new Date(nowMs - f.photoRetentionDays * 86_400_000).toISOString(),
  };
}

/** True while the 14-day downgrade grace is running for this account row. */
export function inDowngradeGrace(row: { plan: Plan; plan_changed_at: string | null; previous_plan: string | null }, nowMs: number = Date.now()): boolean {
  return (
    row.plan === 'free' &&
    row.previous_plan === 'premium' &&
    !!row.plan_changed_at &&
    nowMs - Date.parse(row.plan_changed_at) < DOWNGRADE_GRACE_DAYS * 86_400_000
  );
}
