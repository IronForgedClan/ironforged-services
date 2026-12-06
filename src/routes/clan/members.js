/**
 * Clan member records and the rank ladder, for the site's staff pages and profiles.
 * - GET /clan/members: signed in + manage_users, view_admin, manage_osrs or is_seasonal_team_member
 * - GET /clan/member/:discordId: signed in; another member's record needs manage_users, view_admin or manage_osrs
 * - POST /clan/members, DELETE /clan/member/:discordId: signed in + manage_users
 * - POST /clan/resolve-rsns: signed in + Events Team brigadier+ (viewerHasEventsPhotoAccess)
 * - GET /clan/ranks/config: public
 * Super admins pass every check.
 */

import { json, error } from '../../utils/response.js';
import { getAuthUser, getUserPermissions, isSuperAdmin } from '../../utils/auth.js';
import { viewerHasEventsPhotoAccess } from '../../lib/staffRank.js';
import { rankIconUrl } from '../../lib/media.js';
import { normalizeRankIconKey, normalizeRsnKey } from './shared.js';

/** Clan member and rank-config routes. Returns null when no route here matches. */
export async function handleMemberRoutes(request, env, url) {
  const { method } = request;
  const db = env.EVENT_TRACK_DB;

  // =========================================================================
  // CLAN MEMBERS
  // =========================================================================

  // GET /clan/members - List clan members
  // is_seasonal_team_member is included so this read gate matches the roster write gate
  // (canManageSeasonalIntegration): seasonal staff who may edit /clan/seasonal-event/teams can
  // pick from real members instead of typing RSNs. This returns the full active clan_members row
  // (discord_id, notes, join_date, rank), not just RSNs.
  if (method === 'GET' && url.pathname === '/clan/members') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const permissions = await getUserPermissions(user.discord_id, env);
    if (
      !isSuperAdmin(user.discord_id, env) &&
      !permissions.includes('manage_users') &&
      !permissions.includes('view_admin') &&
      !permissions.includes('manage_osrs') &&
      !permissions.includes('is_seasonal_team_member')
    ) {
      return error('Forbidden', 403);
    }

    const { results: members } = await db
      .prepare('SELECT * FROM clan_members WHERE is_active = 1 ORDER BY rsn')
      .all();

    return json({ members: members || [] });
  }

  // POST /clan/resolve-rsns - Resolve a batch of RSNs to their Discord identity.
  // Used by the staff Weekly Recap tool to turn WOM leaderboard RSNs into Discord usernames.
  // Access: events team and brigadier+, the same gate as the Weekly Recap page (it returns Discord ids).
  if (method === 'POST' && url.pathname === '/clan/resolve-rsns') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    if (!(await viewerHasEventsPhotoAccess(user, env))) return error('Forbidden', 403);

    let body;
    try {
      body = await request.json();
    } catch {
      return error('Invalid JSON body', 400);
    }

    // Cap the batch so a caller can't request an unbounded cross-DB join.
    const MAX_RSNS = 200;
    const rawList = Array.isArray(body?.rsns) ? body.rsns.slice(0, MAX_RSNS) : [];
    const requestedKeys = new Set();
    for (const raw of rawList) {
      const key = normalizeRsnKey(raw);
      if (key) requestedKeys.add(key);
    }
    if (requestedKeys.size === 0) return json({ map: {} });

    // clan_members (EVENT_TRACK_DB) is the canonical RSN->discord bridge; users (AUTH_DB) carries the
    // Discord username/global name. Mirror enrichRosterMembers' resolution so results stay consistent.
    const [clanRes, authRes] = await Promise.all([
      db
        .prepare('SELECT discord_id, rsn, display_name FROM clan_members WHERE is_active = 1')
        .all()
        .catch(() => ({ results: [] })),
      env.AUTH_DB.prepare(
        'SELECT discord_id, username, global_name, rsn FROM users WHERE is_banned = 0',
      )
        .all()
        .catch(() => ({ results: [] })),
    ]);

    const authByDiscord = new Map();
    const authByRsn = new Map();
    for (const row of authRes.results || []) {
      if (row?.discord_id) authByDiscord.set(String(row.discord_id), row);
      const key = normalizeRsnKey(row?.rsn);
      if (key) authByRsn.set(key, row);
    }
    const clanByRsn = new Map();
    for (const row of clanRes.results || []) {
      const key = normalizeRsnKey(row?.rsn);
      if (key) clanByRsn.set(key, row);
    }

    const map = {};
    for (const key of requestedKeys) {
      const clan = clanByRsn.get(key) || null;
      const auth = clan?.discord_id
        ? authByDiscord.get(String(clan.discord_id)) || authByRsn.get(key)
        : authByRsn.get(key);
      if (!clan && !auth) continue;
      const discordId = String(clan?.discord_id || auth?.discord_id || '').trim() || null;
      const username = String(auth?.username || '').trim() || null;
      const globalName = String(auth?.global_name || '').trim() || null;
      const displayName = String(clan?.display_name || globalName || username || '').trim() || null;
      // Key by normalized RSN so the client can look up by the same normalization it sent.
      map[key] = {
        discord_id: discordId,
        username,
        global_name: globalName,
        display_name: displayName,
      };
    }

    return json({ map });
  }

  // GET /clan/member/:discordId - Get member by Discord ID
  if (method === 'GET' && url.pathname.match(/^\/clan\/member\/\d{17,20}$/)) {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const permissions = await getUserPermissions(user.discord_id, env);
    const discordId = url.pathname.split('/').pop();
    const canReadOtherMembers =
      isSuperAdmin(user.discord_id, env) ||
      permissions.includes('manage_users') ||
      permissions.includes('view_admin') ||
      permissions.includes('manage_osrs');
    if (!canReadOtherMembers && String(user.discord_id) !== String(discordId)) {
      return error('Forbidden', 403);
    }

    const member = await db
      .prepare('SELECT * FROM clan_members WHERE discord_id = ?')
      .bind(discordId)
      .first();

    if (!member) {
      return error('Member not found', 404);
    }

    return json({ member });
  }

  // POST /clan/members - Add/update clan member
  if (method === 'POST' && url.pathname === '/clan/members') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    const permissions = await getUserPermissions(user.discord_id, env);
    if (!isSuperAdmin(user.discord_id, env) && !permissions.includes('manage_users')) {
      return error('Forbidden', 403);
    }

    const body = await request.json();
    const { discord_id, rsn, display_name, rank } = body;

    if (!rsn) {
      return error('rsn is required');
    }

    await db
      .prepare(
        `
      INSERT INTO clan_members (discord_id, rsn, display_name, rank, created_at, updated_at)
      VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))
      ON CONFLICT(discord_id) DO UPDATE SET
        rsn = excluded.rsn,
        display_name = COALESCE(excluded.display_name, display_name),
        rank = COALESCE(excluded.rank, rank),
        updated_at = datetime('now')
    `,
      )
      .bind(discord_id || null, rsn, display_name || rsn, rank || null)
      .run();

    return json({ success: true });
  }

  if (method === 'DELETE' && url.pathname.match(/^\/clan\/member\/\d{17,20}$/)) {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    const permissions = await getUserPermissions(user.discord_id, env);
    if (!isSuperAdmin(user.discord_id, env) && !permissions.includes('manage_users')) {
      return error('Forbidden', 403);
    }

    const discordId = url.pathname.split('/').pop();

    await db.prepare('DELETE FROM clan_members WHERE discord_id = ?').bind(discordId).run();

    return json({ success: true });
  }

  // =========================================================================
  // RANK CONFIGURATION
  // =========================================================================

  // GET /clan/ranks/config - Get rank configuration
  if (method === 'GET' && url.pathname === '/clan/ranks/config') {
    const dbRanks = await db
      .prepare('SELECT * FROM clan_rank_config ORDER BY min_points DESC')
      .all();
    const ranks = dbRanks.results || [];
    const normalizedRanks = (ranks || []).map((row) => {
      const iconKey = normalizeRankIconKey(row?.icon || row?.rank_name || row?.id || 'iron');
      return {
        ...row,
        icon_url: rankIconUrl(url.origin, row?.icon_url, iconKey),
      };
    });
    return json({ ranks: normalizedRanks });
  }

  return null;
}
