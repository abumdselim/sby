// Standby — GET /api/health: {ok, db, ts} with a SELECT 1 subcheck.
// Doubles as the target for a free external uptime monitor and warms
// cold starts.

import type { Env } from '../lib/types';
import { jsonOk } from '../lib/types';

export async function handleHealth(env: Env): Promise<Response> {
  let db = false;
  try {
    const r = await env.DB.prepare('SELECT 1 AS one').first<{ one: number }>();
    db = r?.one === 1;
  } catch {
    db = false;
  }
  return jsonOk({ db, ts: new Date().toISOString() });
}
