/**
 * Data for the staging "preview as" picker (lib/preview.js): the ranks and current roster teams
 * to choose from, and a member search. Staging and real super admins only; 404 elsewhere so the
 * routes look absent on production.
 * - GET /auth/preview/options
 * - GET /auth/preview/members?q=
 */

import { json, error } from '../utils/response.js';
import { getAuthUser, isSuperAdmin } from '../utils/auth.js';
import { getSeasonalTeams, resolveRosterEventId } from '../lib/seasonalTeams.js';

const RANKS = [
  ['member', 'Member'],
  ['staff', 'Staff'],
  ['brigadier', 'Brigadier'],
  ['admiral', 'Admiral'],
  ['marshal', 'Marshal'],
  ['deputy_owner', 'Deputy Owner'],
  ['owner', 'Owner'],
].map(([id, label]) => ({ id, label }));

const MEMBER_LIMIT = 20;

/**
 * @param {Request} request
 * @param {object} env
 * @param {URL} url
 * @returns {Promise<Response|null>} Null when the path is not a picker route.
 */
export async function handlePreviewRoutes(request, env, url) {
  if (request.method !== 'GET') return null;
  if (url.pathname !== '/auth/preview/options' && url.pathname !== '/auth/preview/members') {
    return null;
  }
  if (env.ENVIRONMENT !== 'staging') return error('Not found', 404);

  // Judged on the real identity, so an admin who is mid-preview can still reopen the picker.
  const realId = env.PREVIEW?.realDiscordId ?? (await getAuthUser(request, env))?.discord_id;
  if (!realId || !isSuperAdmin(realId, env)) return error('Not found', 404);

  if (url.pathname === '/auth/preview/options') {
    const { eventId } = await resolveRosterEventId(env, null);
    const roster = eventId ? await getSeasonalTeams(env.EVENT_TRACK_DB, eventId) : { teams: [] };
    return json({
      ranks: RANKS,
      teams: roster.teams.map((t) => ({ slot: t.slot, name: t.name ?? `Team ${t.slot}` })),
    });
  }

  const q = (url.searchParams.get('q') ?? '').trim();
  if (q.length < 2) return json([]);
  const { results } = await env.EVENT_TRACK_DB.prepare(
    `SELECT discord_id, rsn FROM clan_members
     WHERE is_active = 1 AND discord_id IS NOT NULL AND instr(lower(rsn), lower(?)) > 0
     ORDER BY rsn COLLATE NOCASE LIMIT ?`,
  )
    .bind(q, MEMBER_LIMIT)
    .all();
  return json(results);
}
