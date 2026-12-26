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

/** The schema default from 0003 — a row at this value is "no override". */
const QUOTA_DEFAULT = 1000;

export type Plan = 'free' | 'premium';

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
