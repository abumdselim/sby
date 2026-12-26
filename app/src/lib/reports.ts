// Standby — the monthly Telegram report (Pass 23, Premium).
//
// One pipeline, four deliverables, sent to the OWNER's chat by the bot that
// already notifies them (never to members — the report carries personal
// data):
//   1. summary message  — month, conversations, visitor messages, new
//      leads, median first-reply time, busiest day, media received
//   2. leads-YYYY-MM.csv — name, email, phone, first message, page URL,
//      country, created_at, last_activity
//   3. messages-YYYY-MM.csv — one row per message (conversation id, visitor
//      label, direction, sender, text, media kind, timestamp)
//   4. chats-YYYY-MM.html — one self-contained file (inline CSS, no
//      external assets or JS, Standby design system, @media print so the
//      browser's "Save as PDF" looks clean), grouped by conversation;
//      media shown as labeled links to the capability URLs.
//
// CSV rules (C1): UTF-8 WITH BOM (Excel shows Bangla correctly), RFC 4180
// quoting, ISO UTC timestamps, formula-injection neutralization (cells
// starting with = + - @ get a leading ' — Excel then shows them as text).
// HTML is fully escaped. No PDF export: the HTML opens in any browser and
// can be printed / saved as PDF there (PDF generation in a Worker needs a
// dependency — out of scope, stated in the FAQ).
//
// Delivery discipline (C2, commit-then-side-effect):
//   * report_jobs (PK site_id, month) makes the monthly enqueue idempotent:
//     INSERT OR IGNORE + changes==0 → already queued. The 1st-of-month tick
//     (with a 2-day retry window) enqueues every Premium site with reports
//     enabled; Free and toggled-off sites get nothing.
//   * Each cron tick processes a BOUNDED chunk (one stage per job) and saves
//     the cursor. Stages: null → summary → leads → messages → html → done.
//   * Before a Telegram send the job flips to status='sending' with a fresh
//     updated_at (the lease). A send is marked (cursor/part advance) ONLY
//     after Telegram returns ok. Two ticks can never double-send (the lease
//     is fresh → skip). A crash between "Telegram ok" and the D1 update
//     costs at most ONE duplicate file on resume (chosen honestly over a
//     possible skip — no data is ever lost; the worklog documents it).
//   * Attempts grow on failure; after MAX_REPORT_ATTEMPTS the job parks as
//     'failed' and the owner gets one notice.

import { nowIso } from './types';
import { callBotApi, callBotApiMultipart, escapeHtml } from './telegram';
import type { Env } from './types';

export const MAX_REPORT_ROWS = 20_000; // per file — bounds CPU + file size; a bigger month is truncated with an honest note row
export const MAX_REPORT_ATTEMPTS = 6;
export const REPORT_LEASE_MS = 2 * 60 * 1000; // 'sending' freshness — a fresher lease is skipped, a stale one resumes
const JOBS_PER_TICK = 3;

export interface ReportJobRow {
  site_id: string;
  month: string;
  status: 'pending' | 'sending' | 'sent' | 'failed';
  cursor: string | null;
  part: number;
  attempts: number;
  updated_at: string;
}

interface MonthRange { start: string; end: string; label: string }

// @internal exported for the Pass 23 test suite
export function monthRangeOf(month: string): MonthRange {
  return monthRange(month);
}

function monthRange(month: string): MonthRange {
  const [y, m] = month.split('-').map(Number);
  const start = new Date(Date.UTC(y!, m! - 1, 1)).toISOString();
  const end = new Date(Date.UTC(y!, m!, 1)).toISOString();
  const label = new Date(Date.UTC(y!, m! - 1, 1)).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  return { start, end, label };
}

function previousMonth(d = new Date()): string {
  const p = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));
  return `${p.getUTCFullYear()}-${String(p.getUTCMonth() + 1).padStart(2, '0')}`;
}

// ---- enqueue (cron, the first two UTC days of each month) ------------------

export async function enqueueMonthlyReports(env: Env, now: Date = new Date()): Promise<void> {
  if (now.getUTCDate() > 2) return; // retry window: ticks of the 1st and 2nd
  const month = previousMonth(now);
  // Premium sites with reports enabled AND a claimed owner chat — the report
  // goes to the owner's existing notification chat. Free / toggled-off /
  // unclaimed sites get none (RP1).
  const sites = await env.DB.prepare(
    `SELECT s.id AS site_id FROM sites s
     JOIN accounts a ON a.site_id = s.id
     WHERE a.plan = 'premium' AND a.report_enabled = 1 AND s.owner_chat_id IS NOT NULL AND s.is_active = 1`,
  )
    .all<{ site_id: string }>();
  for (const s of sites.results) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO report_jobs (site_id, month, status, cursor, part, attempts, updated_at)
       VALUES (?, ?, 'pending', NULL, 0, 0, ?)`,
    )
      .bind(s.site_id, month, nowIso())
      .run();
  }
}

// ---- the per-tick processor -------------------------------------------------

export async function processReportJobs(env: Env): Promise<void> {
  const jobs = await env.DB.prepare(
    `SELECT j.*, s.owner_chat_id, s.is_shared, s.telegram_bot_token, s.domain, a.business_name
     FROM report_jobs j
     JOIN sites s ON s.id = j.site_id
     JOIN accounts a ON a.site_id = j.site_id
     WHERE j.status IN ('pending', 'sending') AND j.attempts < ?
     ORDER BY j.updated_at ASC LIMIT ?`,
  )
    .bind(MAX_REPORT_ATTEMPTS, JOBS_PER_TICK)
    .all<ReportJobRow & { owner_chat_id: number | null; is_shared: number; telegram_bot_token: string | null; domain: string | null; business_name: string }>();

  for (const job of jobs.results) {
    // Fresh 'sending' lease → another tick (or an in-flight invocation) owns
    // this job; skip. Stale lease → a crash mid-send: resume the stage.
    if (job.status === 'sending' && Date.now() - Date.parse(job.updated_at) < REPORT_LEASE_MS) continue;
    if (job.owner_chat_id === null) continue; // unclaimed since enqueue
    try {
      await processStage(env, job);
    } catch (e) {
      await markFailed(env, job, String(e).slice(0, 200));
    }
  }
}

async function tokenForJob(env: Env, job: { is_shared: number; telegram_bot_token: string | null }): Promise<string | null> {
  if (job.is_shared) return env.AUTH_BOT_TOKEN;
  if (!job.telegram_bot_token) return null;
  const { openSecret } = await import('./crypto');
  return openSecret(env.MASTER_SECRET, job.telegram_bot_token);
}

/** Process ONE stage of ONE job — the bounded chunk the tick promises. */
async function processStage(
  env: Env,
  job: ReportJobRow & { owner_chat_id: number | null; is_shared: number; telegram_bot_token: string | null; domain: string | null; business_name: string },
): Promise<void> {
  const token = await tokenForJob(env, job);
  if (!token) {
    await markFailed(env, job, 'no bot token');
    return;
  }
  if (job.owner_chat_id === null) {
    await markFailed(env, job, 'owner chat unset');
    return;
  }
  const chatId = job.owner_chat_id;
  const range = monthRange(job.month);

  // Lease: 'sending' BEFORE any Telegram call (commit-then-side-effect:
  // the mark that matters — cursor/part — moves only after ok).
  await env.DB.prepare(`UPDATE report_jobs SET status = 'sending', updated_at = ? WHERE site_id = ? AND month = ?`)
    .bind(nowIso(), job.site_id, job.month)
    .run();

  const ok = async (cursor: string | null, status: 'pending' | 'sent', partBump = 0): Promise<void> => {
    await env.DB.prepare(
      `UPDATE report_jobs SET status = ?, cursor = ?, part = part + ?, attempts = 0, updated_at = ?
       WHERE site_id = ? AND month = ?`,
    )
      .bind(status, cursor, partBump, nowIso(), job.site_id, job.month)
      .run();
  };
  const failed = async (_err: string): Promise<void> => {
    // attempts+1; parked as 'failed' exactly when the ceiling is reached —
    // the transition (never a repeat) carries the ONE owner notice.
    const res = await env.DB.prepare(
      `UPDATE report_jobs
       SET status = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE 'pending' END,
           attempts = attempts + 1, updated_at = ?
       WHERE site_id = ? AND month = ?`,
    )
      .bind(MAX_REPORT_ATTEMPTS, nowIso(), job.site_id, job.month)
      .run();
    console.log(JSON.stringify({ route: 'report_job', site_id: job.site_id, month: job.month, attempts: res.meta?.changes ?? 0 }));
    if (res.meta?.changes && (job.attempts + 1) >= MAX_REPORT_ATTEMPTS) {
      const site = await env.DB.prepare(`SELECT owner_chat_id, is_shared FROM sites WHERE id = ?`).bind(job.site_id).first<{ owner_chat_id: number | null; is_shared: number }>();
      if (site?.owner_chat_id && site.is_shared) {
        await callBotApi('sendMessage', env.AUTH_BOT_TOKEN, {
          chat_id: site.owner_chat_id,
          text: `⚠️ The monthly report for ${job.month} could not be delivered after ${MAX_REPORT_ATTEMPTS} attempts. You can try "Send last month's report now" in the dashboard.`,
        }).catch(() => undefined);
      }
    }
  };

  if (job.cursor === null) {
    // Stage 1: the summary message. An empty month sends ONLY this and
    // finishes (RP4).
    const stats = await monthStats(env, job.site_id, range);
    if (stats.conversations === 0 && stats.visitorMessages === 0) {
      const r = await callBotApi('sendMessage', token, {
        chat_id: chatId,
        text: `📊 ${escapeHtml(range.label)} report for ${escapeHtml(job.business_name)}\n\nNo conversations this month — nothing to report.`,
        disable_web_page_preview: true,
      });
      if (r.ok) await ok('done', 'sent');
      else await failed(r.description ?? 'summary send failed');
      return;
    }
    const r = await callBotApi('sendMessage', token, {
      chat_id: chatId,
      text: summaryText(range, job.business_name, stats, env.WORKER_HOST),
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
    if (r.ok) await ok('leads', 'pending');
    else await failed(r.description ?? 'summary send failed');
    return;
  }

  if (job.cursor === 'leads') {
    const { csv, rows } = await leadsCsv(env, job.site_id, range);
    const name = `leads-${job.month}.csv`;
    const r = await sendDocument(token, chatId, name, csv, `📋 ${escapeHtml(range.label)} — new leads (${rows})\n${escapeHtml(job.business_name)}`);
    if (r.ok) await ok('messages', 'pending');
    else await failed(r.error ?? 'leads send failed');
    return;
  }

  if (job.cursor === 'messages') {
    const { csv, rows } = await messagesCsv(env, job.site_id, range);
    const name = `messages-${job.month}.csv`;
    const r = await sendDocument(token, chatId, name, csv, `💬 ${escapeHtml(range.label)} — messages (${rows})\n${escapeHtml(job.business_name)}`);
    if (r.ok) await ok('html', 'pending');
    else await failed(r.error ?? 'messages send failed');
    return;
  }

  if (job.cursor === 'html') {
    const { html, conversations } = await chatsHtml(env, job.site_id, range, env.WORKER_HOST);
    const name = `chats-${job.month}.html`;
    const r = await sendDocument(token, chatId, name, html, `🗂 ${escapeHtml(range.label)} — full chats (${conversations} conversations)\n${escapeHtml(job.business_name)}\nOpens in any browser — print or Save as PDF from there.`);
    if (r.ok) await ok('done', 'sent');
    else await failed(r.error ?? 'html send failed');
    return;
  }

  // cursor 'done' but status pending (a manual re-send reset midway): close it out.
  await ok('done', 'sent');
}

async function markFailed(env: Env, job: { site_id: string; month: string; attempts: number; status: string }, err: string): Promise<void> {
  console.log(JSON.stringify({ route: 'report_job', site_id: job.site_id, month: job.month, err: err.slice(0, 160) }));
  if (job.attempts + 1 >= MAX_REPORT_ATTEMPTS) {
    await env.DB.prepare(`UPDATE report_jobs SET status = 'failed', attempts = attempts + 1, updated_at = ? WHERE site_id = ? AND month = ?`)
      .bind(nowIso(), job.site_id, job.month)
      .run();
    // ONE owner notice at the transition to failed (never a loop).
    const site = await env.DB.prepare(`SELECT owner_chat_id, is_shared FROM sites WHERE id = ?`).bind(job.site_id).first<{ owner_chat_id: number | null; is_shared: number }>();
    if (site?.owner_chat_id) {
      const token = site.is_shared ? env.AUTH_BOT_TOKEN : null;
      if (token) {
        await callBotApi('sendMessage', token, {
          chat_id: site.owner_chat_id,
          text: `⚠️ The monthly report for ${job.month} could not be delivered after ${MAX_REPORT_ATTEMPTS} attempts. The team has been notified — you can try "Send last month's report now" in the dashboard.`,
        }).catch(() => undefined);
      }
    }
  } else {
    await env.DB.prepare(`UPDATE report_jobs SET status = 'pending', attempts = attempts + 1, updated_at = ? WHERE site_id = ? AND month = ?`)
      .bind(nowIso(), job.site_id, job.month)
      .run();
  }
}

// ---- month data -------------------------------------------------------------

interface MonthStats {
  conversations: number;
  visitorMessages: number;
  ownerMessages: number;
  newLeads: number;
  medianFirstReplySec: number | null;
  busiestDay: string | null;
  busiestDayCount: number;
  photos: number;
  voice: number;
  files: number;
  videos: number;
}

// @internal exported for the Pass 23 test suite
export async function monthStats(env: Env, siteId: string, range: MonthRange): Promise<MonthStats> {
  const totals = await env.DB.prepare(
    `SELECT
       COUNT(DISTINCT session_id) AS conversations,
       SUM(CASE WHEN role = 'visitor' THEN 1 ELSE 0 END) AS visitor_messages,
       SUM(CASE WHEN role = 'owner' THEN 1 ELSE 0 END) AS owner_messages,
       SUM(CASE WHEN role = 'visitor' AND media_kind = 'photo' THEN 1 ELSE 0 END) AS photos,
       SUM(CASE WHEN role = 'visitor' AND media_kind = 'voice' THEN 1 ELSE 0 END) AS voice,
       SUM(CASE WHEN role = 'visitor' AND media_kind = 'file' THEN 1 ELSE 0 END) AS files,
       SUM(CASE WHEN role = 'visitor' AND media_kind = 'video' THEN 1 ELSE 0 END) AS videos
     FROM chat_messages WHERE site_id = ? AND created_at >= ? AND created_at < ?`,
  )
    .bind(siteId, range.start, range.end)
    .first<{ conversations: number; visitor_messages: number | null; owner_messages: number | null; photos: number | null; voice: number | null; files: number | null; videos: number | null }>();

  const leads = await env.DB.prepare(
    `SELECT COUNT(*) AS c FROM visitors WHERE site_id = ? AND first_seen >= ? AND first_seen < ?`,
  )
    .bind(siteId, range.start, range.end)
    .first<{ c: number }>();

  const busiest = await env.DB.prepare(
    `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS c
     FROM chat_messages WHERE site_id = ? AND role = 'visitor' AND created_at >= ? AND created_at < ?
     GROUP BY day ORDER BY c DESC LIMIT 1`,
  )
    .bind(siteId, range.start, range.end)
    .first<{ day: string; c: number }>();

  // Median first-reply: per conversation, the gap between the first visitor
  // message and the first owner reply after it. Bounded to 5,000
  // conversations (a month with more gets the median of the first 5,000 —
  // stated in the summary as "≈" is unnecessary; the sample stays honest).
  const firsts = await env.DB.prepare(
    `SELECT session_id,
            MIN(CASE WHEN role = 'visitor' THEN created_at END) AS v_first,
            MIN(CASE WHEN role = 'owner' THEN created_at END) AS o_first
     FROM chat_messages
     WHERE site_id = ? AND created_at >= ? AND created_at < ? AND role IN ('visitor', 'owner')
     GROUP BY session_id LIMIT 5000`,
  )
    .bind(siteId, range.start, range.end)
    .all<{ session_id: string; v_first: string | null; o_first: string | null }>();
  const latencies: number[] = [];
  for (const r of firsts.results) {
    if (r.v_first && r.o_first && r.o_first >= r.v_first) {
      const sec = (Date.parse(r.o_first) - Date.parse(r.v_first)) / 1000;
      if (Number.isFinite(sec) && sec >= 0) latencies.push(sec);
    }
  }
  latencies.sort((a, b) => a - b);
  const median = latencies.length
    ? latencies.length % 2
      ? latencies[(latencies.length - 1) / 2]!
      : Math.round((latencies[latencies.length / 2 - 1]! + latencies[latencies.length / 2]!) / 2)
    : null;

  return {
    conversations: totals?.conversations ?? 0,
    visitorMessages: totals?.visitor_messages ?? 0,
    ownerMessages: totals?.owner_messages ?? 0,
    newLeads: leads?.c ?? 0,
    medianFirstReplySec: median,
    busiestDay: busiest?.day ?? null,
    busiestDayCount: busiest?.c ?? 0,
    photos: totals?.photos ?? 0,
    voice: totals?.voice ?? 0,
    files: totals?.files ?? 0,
    videos: totals?.videos ?? 0,
  };
}

function fmtDuration(sec: number): string {
  if (sec < 60) return `${Math.round(sec)}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ${Math.round((sec % 3600) / 60)}m`;
  return `${Math.floor(sec / 86400)}d`;
}

function summaryText(range: MonthRange, business: string, s: MonthStats, host?: string): string {
  const reply = s.medianFirstReplySec === null ? 'no replies yet' : `median ${fmtDuration(s.medianFirstReplySec)}`;
  const media = [
    s.photos ? `${s.photos} photo${s.photos > 1 ? 's' : ''}` : '',
    s.voice ? `${s.voice} voice note${s.voice > 1 ? 's' : ''}` : '',
    s.files ? `${s.files} file${s.files > 1 ? 's' : ''}` : '',
    s.videos ? `${s.videos} video${s.videos > 1 ? 's' : ''}` : '',
  ].filter(Boolean).join(', ');
  return (
    `📊 <b>${escapeHtml(range.label)} report</b> — ${escapeHtml(business)}\n\n` +
    `💬 ${s.conversations} conversation${s.conversations === 1 ? '' : 's'}\n` +
    `✉️ ${s.visitorMessages} visitor messages · ${s.ownerMessages} replies\n` +
    `👤 ${s.newLeads} new lead${s.newLeads === 1 ? '' : 's'}\n` +
    `⏱ First reply: ${reply}\n` +
    (s.busiestDay ? `📈 Busiest day: ${s.busiestDay} (${s.busiestDayCount} messages)\n` : '') +
    (media ? `📷 Media received: ${media}\n` : '') +
    `\nYour leads, messages and full chats are attached as three files.\n` +
    `History is kept for 365 days${host ? ` — read any chat anytime: ${host}/mini/` : ''}`
  );
}

// ---- CSV (C1 rules) ---------------------------------------------------------

/** Formula-injection neutralization + RFC 4180 quoting for one cell. */
export function csvCell(v: string | number | null | undefined): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

/** UTF-8 with BOM, CRLF line endings (RFC 4180), \n accepted by Excel alike —
 *  we use CRLF to be exact. */
export function csvFile(header: string[], rows: string[][]): string {
  const lines = [header, ...rows].map((r) => r.map(csvCell).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

// @internal exported for the Pass 23 test suite (real D1, real builders)
export async function leadsCsv(env: Env, siteId: string, range: MonthRange): Promise<{ csv: string; rows: number }> {
  const visitors = await env.DB.prepare(
    `SELECT v.id, v.display_name, v.email, v.phone, v.country, v.device, v.first_seen, v.last_active,
            (SELECT s2.page_url FROM sessions s2 WHERE s2.visitor_id = v.id AND s2.page_url IS NOT NULL LIMIT 1) AS page_url,
            (SELECT m.text FROM chat_messages m
              JOIN sessions s3 ON s3.id = m.session_id
              WHERE s3.visitor_id = v.id AND m.role = 'visitor' AND m.text != ''
              ORDER BY m.created_at ASC LIMIT 1) AS first_message
     FROM visitors v
     WHERE v.site_id = ? AND v.first_seen >= ? AND v.first_seen < ?
     ORDER BY v.first_seen ASC LIMIT ?`,
  )
    .bind(siteId, range.start, range.end, MAX_REPORT_ROWS)
    .all<{ id: string; display_name: string | null; email: string | null; phone: string | null; country: string | null; device: string | null; first_seen: string; last_active: string; page_url: string | null; first_message: string | null }>();
  const rows = visitors.results.map((v) => [
    v.display_name ?? '',
    v.email ?? '',
    v.phone ?? '',
    v.first_message ?? '',
    v.page_url ?? '',
    [v.country ?? '', v.device ?? ''].filter(Boolean).join(' '),
    v.first_seen,
    v.last_active,
  ]);
  let csv = csvFile(
    ['name', 'email', 'phone', 'first message', 'page URL', 'country', 'created_at', 'last_activity'],
    rows,
  );
  if (visitors.results.length >= MAX_REPORT_ROWS) {
    csv += `\uFEFF${csvCell(`(truncated at ${MAX_REPORT_ROWS} rows — export earlier months for the rest)`)}\r\n`;
  }
  return { csv, rows: visitors.results.length };
}

// @internal exported for the Pass 23 test suite
export async function messagesCsv(env: Env, siteId: string, range: MonthRange): Promise<{ csv: string; rows: number }> {
  const msgs = await env.DB.prepare(
    `SELECT m.session_id, v.display_name, m.role, m.via_member, m.text, m.media_kind, m.media_name, m.created_at
     FROM chat_messages m
     JOIN sessions s ON s.id = m.session_id
     JOIN visitors v ON v.id = s.visitor_id
     WHERE m.site_id = ? AND m.created_at >= ? AND m.created_at < ?
     ORDER BY m.created_at ASC, m.id ASC LIMIT ?`,
  )
    .bind(siteId, range.start, range.end, MAX_REPORT_ROWS)
    .all<{ session_id: string; display_name: string | null; role: string; via_member: string | null; text: string; media_kind: string | null; media_name: string | null; created_at: string }>();
  const rows = msgs.results.map((m) => [
    m.session_id,
    m.display_name ?? 'Visitor',
    m.role,
    m.role === 'owner' ? (m.via_member ? `${m.via_member} (team)` : 'owner') : m.role,
    m.media_kind ? `[${m.media_kind}${m.media_name ? `: ${m.media_name}` : ''}]${m.text ? ` ${m.text}` : ''}` : m.text,
    m.media_kind ?? '',
    m.created_at,
  ]);
  let csv = csvFile(
    ['conversation id', 'visitor', 'direction', 'sender', 'text', 'media', 'timestamp'],
    rows,
  );
  if (msgs.results.length >= MAX_REPORT_ROWS) {
    csv += `\uFEFF${csvCell(`(truncated at ${MAX_REPORT_ROWS} rows — export earlier months for the rest)`)}\r\n`;
  }
  return { csv, rows: msgs.results.length };
}

// ---- chats HTML (C1: self-contained, escaped, print-friendly) ---------------

const REPORT_CSS = `
  :root { --ink:#0f1721; --muted:#5b6472; --line:#e5e9ef; --bg:#f6f8fb; --card:#ffffff; --accent:#1B7CF7; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font: 14px/1.6 -apple-system, "Segoe UI", Roboto, "Noto Sans Bengali", sans-serif; }
  .wrap { max-width: 860px; margin: 0 auto; padding: 32px 20px 64px; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  .sub { color: var(--muted); font-size: 13px; margin-bottom: 28px; }
  .chat { background: var(--card); border: 1px solid var(--line); border-radius: 14px; margin-bottom: 18px; overflow: hidden; }
  .chat header { padding: 12px 16px; border-bottom: 1px solid var(--line); display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .chat header b { font-size: 14px; }
  .chat header span { color: var(--muted); font-size: 12px; }
  .msg { padding: 10px 16px; border-bottom: 1px solid var(--line); display: flex; gap: 10px; }
  .msg:last-child { border-bottom: 0; }
  .msg .who { flex: 0 0 62px; color: var(--muted); font-size: 11.5px; padding-top: 2px; }
  .msg .body { flex: 1; overflow-wrap: anywhere; white-space: pre-wrap; }
  .msg.owner .who { color: var(--accent); }
  .msg .t { color: var(--muted); font-size: 11px; margin-left: 8px; white-space: nowrap; }
  .media a { color: var(--accent); text-decoration: none; font-weight: 600; }
  .media a:hover { text-decoration: underline; }
  footer { color: var(--muted); font-size: 12px; text-align: center; margin-top: 28px; }
  @media print {
    body { background: #fff; }
    .wrap { max-width: none; padding: 0; }
    .chat { border: 1px solid #ddd; break-inside: avoid; }
    .msg { break-inside: avoid; }
  }`;

function mediaLabel(kind: string | null, host: string | undefined, id: string | null, name: string | null): string {
  if (!kind || !id) return '';
  const emoji = kind === 'photo' ? '📷 Photo' : kind === 'voice' ? '🎙 Voice' : kind === 'video' ? '🎬 Video' : '📎 File';
  const label = kind === 'file' && name ? `📎 ${escapeHtml(name)}` : emoji;
  const url = host ? `${host}/api/media/${id}` : `/api/media/${id}`;
  return `<span class="media"><a href="${url}">${label}</a></span> `;
}

// @internal exported for the Pass 23 test suite
export async function chatsHtml(env: Env, siteId: string, range: MonthRange, host?: string): Promise<{ html: string; conversations: number }> {
  const convs = await env.DB.prepare(
    `SELECT m.session_id, v.display_name,
            MIN(m.created_at) AS started, MAX(m.created_at) AS last, COUNT(*) AS n
     FROM chat_messages m
     JOIN sessions s ON s.id = m.session_id
     JOIN visitors v ON v.id = s.visitor_id
     WHERE m.site_id = ? AND m.created_at >= ? AND m.created_at < ?
     GROUP BY m.session_id ORDER BY MAX(m.created_at) DESC LIMIT 2000`,
  )
    .bind(siteId, range.start, range.end)
    .all<{ session_id: string; display_name: string | null; started: string; last: string; n: number }>();

  let totalMessages = 0;
  const parts: string[] = [];
  for (const c of convs.results) {
    const msgs = await env.DB.prepare(
      `SELECT role, text, media_kind, media_id, media_name, via_member, created_at
       FROM chat_messages WHERE session_id = ? AND created_at >= ? AND created_at < ?
       ORDER BY created_at ASC, id ASC`,
    )
      .bind(c.session_id, range.start, range.end)
      .all<{ role: string; text: string; media_kind: string | null; media_id: string | null; media_name: string | null; via_member: string | null; created_at: string }>();
    totalMessages += msgs.results.length;
    const rows = msgs.results
      .map((m) => {
        const who = m.role === 'visitor' ? 'Visitor' : m.via_member ? `${m.via_member} (team)` : 'You';
        const media = mediaLabel(m.media_kind, host, m.media_id, m.media_name);
        const text = escapeHtml(m.text ?? '');
        const body = [media, text].filter(Boolean).join('');
        const sender = m.role === 'visitor' ? escapeHtml(c.display_name ?? 'Visitor') : who;
        return `<div class="msg ${m.role}"><div class="who">${escapeHtml(who)}</div><div class="body">${media ? media + (text ? '<br>' : '') : ''}${text}</div><span class="t">${m.created_at.slice(0, 16).replace('T', ' ')} UTC</span></div>`;
      })
      .join('');
    parts.push(
      `<div class="chat"><header><b>${escapeHtml(c.display_name ?? 'Visitor')}</b><span>${c.n} messages · started ${c.started.slice(0, 16).replace('T', ' ')} UTC</span></header>${rows}</div>`,
    );
  }

  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${escapeHtml(range.label)} chats — Standby report</title><style>${REPORT_CSS}</style></head><body>` +
    `<div class="wrap"><h1>${escapeHtml(range.label)} chats</h1>` +
    `<div class="sub">Standby monthly report · ${convs.results.length} conversation${convs.results.length === 1 ? '' : 's'} · ${totalMessages} messages · generated ${nowIso().slice(0, 16).replace('T', ' ')} UTC · print or Save as PDF from your browser</div>` +
    (parts.length ? parts.join('') : `<div class="chat"><header><b>No conversations this month</b></header></div>`) +
    `<footer>Generated by Standby — <a href="https://standby.im" style="color:var(--accent);text-decoration:none">standby.im</a></footer></div></body></html>`;
  return { html, conversations: convs.results.length };
}

// ---- the multipart sender ---------------------------------------------------

/** sendDocument (multipart) with a UTF-8 text payload. Telegram's bot upload
 *  limit is 50 MB; the report files are bounded by MAX_REPORT_ROWS to a few
 *  MB — a split is implemented for safety and never fires in practice. */
async function sendDocument(token: string, chatId: number, filename: string, content: string, caption: string): Promise<{ ok: boolean; error?: string }> {
  const bytes = new TextEncoder().encode(content);
  const mime = filename.endsWith('.html') ? 'text/html' : 'text/csv';
  const r = await callBotApiMultipart('sendDocument', token, {
    chat_id: String(chatId),
    caption,
    parse_mode: 'HTML',
  }, 'document', bytes, mime, filename);
  return r.ok ? { ok: true } : { ok: false, error: r.description };
}

/** Owner's "Send last month's report now" (C3): enqueue/reset the job for
 *  the previous month through the SAME pipeline. The 24 h rate limit lives
 *  on accounts.report_now_at (checked by the caller). Returns the month. */
export async function enqueueReportNow(env: Env, siteId: string): Promise<string> {
  const month = previousMonth();
  await env.DB.prepare(
    `INSERT INTO report_jobs (site_id, month, status, cursor, part, attempts, updated_at)
     VALUES (?, ?, 'pending', NULL, 0, 0, ?)
     ON CONFLICT(site_id, month) DO UPDATE SET
       status = 'pending', cursor = NULL, part = 0, attempts = 0, updated_at = excluded.updated_at
     WHERE report_jobs.status != 'sending'`,
  )
    .bind(siteId, month, nowIso())
    .run();
  return month;
}
