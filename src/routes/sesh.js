/**
 * The sesh.fyi events calendar: host names for sesh-calendar-worker and the site's manual resync.
 * - GET /sesh-author-map: X-Service-Key header must equal SERVICE_KEY
 * - POST /sesh/sync (alias /sesh-sync): signed in + manage_events, view_events_admin or is_events_team_member (or super admin)
 */

import { json, error } from '../utils/response.js';
import { initClanTables } from '../db/init.js';
import { getAuthUser, getUserPermissions, isSuperAdmin } from '../utils/auth.js';
import { buildSeshAuthorMap } from '../lib/seshAuthorMap.js';

// Any one of these permissions (or super admin) may trigger a manual calendar
// resync. These mirror the events-team RBAC permissions defined in auth schema.
const SYNC_ALLOWED_PERMISSIONS = ['manage_events', 'view_events_admin', 'is_events_team_member'];

/**
 * Verifies service-to-service authentication for sesh map access.
 *
 * @param {Request} request
 * @param {Record<string, unknown>} env
 * @returns {boolean}
 */
function hasValidServiceKey(request, env) {
  const serviceKey = request.headers.get('X-Service-Key');
  return Boolean(serviceKey) && serviceKey === env.SERVICE_KEY;
}

/**
 * Handle sesh routes
 * @param {Request} request
 * @param {object} env
 * @param {URL} url
 * @returns {Promise<Response|null>}
 */
export async function handleSeshRoutes(request, env, url) {
  const { method } = request;
  const db = env.EVENT_TRACK_DB;

  // Ensure tables exist
  await initClanTables(db);

  // GET /sesh-author-map - service-authenticated endpoint for sesh-calendar-worker
  if (method === 'GET' && url.pathname === '/sesh-author-map') {
    if (!hasValidServiceKey(request, env)) {
      return error('Invalid or missing service key', 403);
    }

    // Discord ID -> host name. RSN sources (users / clan_members / Iron Forged)
    // always win so the calendar sheet writes in-game names, not snowflakes.
    // Discord display names and curated overrides are fill-ins only.
    let users = [];
    let clanMembers = [];
    let ironforgedMembers = [];
    let overrides = [];

    try {
      const usersResult = await env.AUTH_DB.prepare(
        'SELECT discord_id, username, global_name, rsn FROM users',
      ).all();
      users = usersResult.results || [];
    } catch (usersError) {
      console.warn(`sesh-author-map: users DB read failed: ${String(usersError).slice(0, 200)}`);
    }

    try {
      const clanResult = await db
        .prepare(
          `SELECT discord_id, rsn FROM clan_members
           WHERE discord_id IS NOT NULL AND TRIM(discord_id) != '' AND TRIM(rsn) != ''`,
        )
        .all();
      clanMembers = clanResult.results || [];
    } catch (clanError) {
      console.warn(`sesh-author-map: clan_members read failed: ${String(clanError).slice(0, 200)}`);
    }

    try {
      const ifResult = await db
        .prepare(
          `SELECT discord_id, nickname FROM ironforged_members
           WHERE discord_id IS NOT NULL AND TRIM(discord_id) != '' AND TRIM(nickname) != ''`,
        )
        .all();
      ironforgedMembers = ifResult.results || [];
    } catch (ifError) {
      // Mirror table is created by the IF sync cron, not initClanTables.
      console.warn(
        `sesh-author-map: ironforged_members read failed: ${String(ifError).slice(0, 200)}`,
      );
    }

    try {
      const overrideResult = await db
        .prepare('SELECT discord_id, display_name FROM sesh_author_map')
        .all();
      overrides = overrideResult.results || [];
    } catch (overrideError) {
      // Curated overrides are optional. Never let a schema/read issue here drop
      // the users/clan-derived map. (Historically a stale `rsn` column crashed
      // this endpoint and forced the worker to write raw Discord IDs.)
      console.warn(`sesh-author-map: override read failed: ${String(overrideError).slice(0, 200)}`);
    }

    const authorMap = buildSeshAuthorMap({
      users,
      clanMembers,
      ironforgedMembers,
      overrides,
    });

    return json({
      authors: authorMap,
      count: Object.keys(authorMap).length,
    });
  }

  // POST /sesh/sync - Authenticated trigger for events-team staff to force the
  // sesh-calendar-worker to re-pull sesh.fyi and re-sync the Google Sheet.
  // Proxies to the worker's /sync using the server-held SERVICE_KEY so the
  // worker secret never reaches the browser.
  if (method === 'POST' && (url.pathname === '/sesh/sync' || url.pathname === '/sesh-sync')) {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    const permissions = await getUserPermissions(user.discord_id, env);
    const allowed =
      isSuperAdmin(user.discord_id, env) ||
      SYNC_ALLOWED_PERMISSIONS.some((permission) => permissions.includes(permission));
    if (!allowed) {
      return error('You do not have permission to sync the events calendar', 403);
    }

    const workerBase = String(env.SESH_WORKER_URL || '').replace(/\/+$/, '');
    if (!workerBase) return error('Sesh worker URL is not configured', 503);
    const serviceKey = String(env.SERVICE_KEY || '').trim();
    if (!serviceKey) return error('Service key is not configured', 503);

    try {
      const syncRes = await fetch(`${workerBase}/sync`, {
        method: 'POST',
        headers: {
          'X-Service-Key': serviceKey,
          Accept: 'application/json',
        },
      });
      const bodyText = await syncRes.text();
      let payload;
      try {
        payload = JSON.parse(bodyText);
      } catch {
        // Worker returned a non-JSON body (unexpected) - surface a trimmed copy.
        payload = { success: syncRes.ok, raw: bodyText.slice(0, 500) };
      }
      return json(payload, syncRes.ok ? 200 : 502);
    } catch (syncError) {
      return error(`Failed to reach sesh worker: ${String(syncError).slice(0, 200)}`, 502);
    }
  }

  return null;
}
