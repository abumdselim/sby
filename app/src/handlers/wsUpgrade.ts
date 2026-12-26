// Standby — GET /api/ws?st=<signed-token>&site_key=...
// Pass 24: the WebSocket can't carry headers on the upgrade, so the signed
// visitor session token rides the `st=` query parameter (a raw session_id is
// no longer accepted — it is a bearer credential and it would sit in URLs).
// The cookie is still honored for same-site embeds. Validates the session,
// then forwards the upgrade into the SessionRoom DO (one per session:
// idFromName(session_id)).

import type { Env } from '../lib/types';
import { ApiError, jsonErr } from '../lib/types';
import { readVisitorSession } from '../lib/visitorSession';

export async function handleWsUpgrade(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const siteKey = url.searchParams.get('site_key') ?? '';
  const st = url.searchParams.get('st');

  const site = await env.DB.prepare(`SELECT id, is_active FROM sites WHERE site_key = ?`)
    .bind(siteKey)
    .first<{ id: string; is_active: number }>();
  if (!site || !site.is_active) throw new ApiError(404, 'invalid_site_key', 'unknown site');

  // Cookie first, then st= — the same resolver every visitor endpoint uses.
  const sessionId = await readVisitorSession(request, site.id, env, st);
  if (!sessionId) throw new ApiError(404, 'not_found', 'no session');

  const sess = await env.DB.prepare(`SELECT id FROM sessions WHERE id = ? AND site_id = ?`)
    .bind(sessionId, site.id)
    .first<{ id: string }>();
  if (!sess) throw new ApiError(404, 'not_found', 'no session');

  if (request.headers.get('upgrade') !== 'websocket') {
    return jsonErr(426, 'bad_request', 'websocket required');
  }

  const stub = env.SESSION_ROOM.get(env.SESSION_ROOM.idFromName(sessionId));
  return stub.fetch(request);
}
