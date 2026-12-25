// Standby — GET /api/ws?session_id=...&site_key=...
// Validates both, then forwards the upgrade into the SessionRoom DO.
// One SessionRoom per session: idFromName(session_id).

import type { Env } from '../lib/types';
import { ApiError, jsonErr } from '../lib/types';

export async function handleWsUpgrade(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const sessionId = url.searchParams.get('session_id') ?? '';
  const siteKey = url.searchParams.get('site_key') ?? '';

  const site = await env.DB.prepare(`SELECT id, is_active FROM sites WHERE site_key = ?`)
    .bind(siteKey)
    .first<{ id: string; is_active: number }>();
  if (!site || !site.is_active) throw new ApiError(404, 'invalid_site_key', 'unknown site');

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
