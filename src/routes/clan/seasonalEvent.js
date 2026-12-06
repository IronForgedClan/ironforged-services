/**
 * The active seasonal event row, its read-visibility gate (requireSeasonalReadAccess) and whether it
 * has ended (titan HP or Delve end). Used by the seasonal, Delve and sign-up routes and the plugin libs; no routes here.
 */

import { getAuthUser, getUserPermissions } from '../../utils/auth.js';
import { viewerHasAdmiralPlusAccess } from '../../lib/staffRank.js';
import { isDelveEnded } from '../../lib/delve.js';
import { fetchSheetScoreboard } from './seasonalSheet.js';

/**
 * Loads the current seasonal event, preferring active > ended > draft, and within a status the
 * most recently updated one. Ended events must stay selectable so post-event Results still
 * resolve the real War of the Titans row (not an older draft leftover).
 *
 * @param {D1Database} db The EVENT_TRACK_DB binding.
 * @returns {Promise<Record<string, any>|null>} The event row, or null when none exists.
 */
/** The event staff are working on: active first, then a draft being set up, then the newest ended one. */
export async function getActiveSeasonalEvent(db) {
  return db
    .prepare(
      `
    SELECT * FROM seasonal_events
    WHERE status IN ('active', 'draft', 'ended', 'complete', 'completed')
    ORDER BY CASE status
      WHEN 'active' THEN 0
      WHEN 'draft' THEN 1
      ELSE 2
    END, updated_at DESC
    LIMIT 1
  `,
    )
    .first();
}

/**
 * Normalizes seasonal visibility scope value.
 *
 * @param {unknown} value
 * @returns {'member' | 'admiral'}
 */
export function normalizeSeasonalVisibilityScope(value) {
  const scope = String(value || '')
    .trim()
    .toLowerCase();
  return scope === 'admiral' ? 'admiral' : 'member';
}

/** In-isolate cache for HP-based "event ended" resolution (avoids a sheet fetch on every poll). */
const seasonalEndedByHpCache = new Map();

/**
 * Remaining titan HP from D1 and/or scoreboard damage — same polarity as `/state`
 * (own starting health minus opposing team's cumulative damage).
 *
 * @param {Record<string, unknown> | null | undefined} event
 * @param {Record<string, unknown> | null} [sheetScore]
 * @returns {{ teamAHp: number, teamBHp: number }}
 */
function remainingTitanHpFromSources(event, sheetScore = null) {
  const teamADmg = sheetScore ? Number(sheetScore.team_a_damage) : Number(event?.team_a_damage);
  const teamBDmg = sheetScore ? Number(sheetScore.team_b_damage) : Number(event?.team_b_damage);
  const safeDmgA = Number.isFinite(teamADmg) ? Math.max(0, teamADmg) : 0;
  const safeDmgB = Number.isFinite(teamBDmg) ? Math.max(0, teamBDmg) : 0;

  const sheetMaxHp =
    sheetScore && Number(sheetScore.titan_max_hp) > 0 ? Number(sheetScore.titan_max_hp) : 0;
  const dbMaxHp = Number(event?.titan_max_hp) > 0 ? Number(event.titan_max_hp) : 0;
  const fallbackMaxHp = sheetMaxHp || dbMaxHp || 1000000;
  const teamAMaxHp =
    sheetScore && Number(sheetScore.team_a_starting_health) > 0
      ? Number(sheetScore.team_a_starting_health)
      : fallbackMaxHp;
  const teamBMaxHp =
    sheetScore && Number(sheetScore.team_b_starting_health) > 0
      ? Number(sheetScore.team_b_starting_health)
      : fallbackMaxHp;

  return {
    teamAHp: Math.max(0, Math.min(teamAMaxHp, teamAMaxHp - safeDmgB)),
    teamBHp: Math.max(0, Math.min(teamBMaxHp, teamBMaxHp - safeDmgA)),
  };
}

/**
 * Whether the event is concluded because a titan has 0 remaining HP (or a winner from that kill).
 * Calendar / ends_at time is intentionally ignored.
 *
 * @param {Record<string, unknown> | null | undefined} event
 * @param {Record<string, unknown> | null} [sheetScore]
 * @returns {boolean}
 */
export function isSeasonalEventEndedByHp(event, sheetScore = null) {
  const status = String(event?.status || '')
    .trim()
    .toLowerCase();
  // Persisted after the sheet kill so cold isolates don't need another Sheets round-trip.
  if (status === 'ended' || status === 'complete' || status === 'completed') return true;

  const { teamAHp, teamBHp } = remainingTitanHpFromSources(event, sheetScore);
  if (teamAHp <= 0 || teamBHp <= 0) return true;
  // Fall back to stored HP columns when damage fields are unavailable.
  if (Number(event?.team_a_hp) <= 0 || Number(event?.team_b_hp) <= 0) return true;
  if (sheetScore && (Number(sheetScore.team_a_hp) <= 0 || Number(sheetScore.team_b_hp) <= 0)) {
    return true;
  }
  const winner = String(sheetScore?.winner || event?.winner || '')
    .trim()
    .toLowerCase();
  return winner === 'team_a' || winner === 'team_b';
}

/**
 * Resolves HP-based event-ended for access gates. Uses D1 first, then the scoreboard sheet.
 * Only caches a positive "ended" result — never caches false (a failed sheet read must not
 * lock members into the admiral-only path for a minute).
 *
 * @param {Record<string, unknown> | null | undefined} event
 * @param {D1Database} [db] When provided, persists status/HP to D1 once the sheet shows a kill.
 * @returns {Promise<boolean>}
 */
export async function resolveSeasonalEventEndedByHp(event, db = null) {
  if (!event) return false;
  if (event.event_type === 'delve') return isDelveEnded(event, Date.now());
  if (isSeasonalEventEndedByHp(event, null)) return true;

  const cacheKey = String(event.id || '');
  const cached = cacheKey ? seasonalEndedByHpCache.get(cacheKey) : null;
  if (cached?.ended) return true;

  const sheetScore = await fetchSheetScoreboard(event).catch(() => null);
  const ended = isSeasonalEventEndedByHp(event, sheetScore);
  if (!ended) return false;

  if (cacheKey) {
    seasonalEndedByHpCache.set(cacheKey, { ended: true, checkedAt: Number.MAX_SAFE_INTEGER });
  }

  // D1 still had draft/near-full HP after the sheet kill — persist so later isolates don't
  // depend on Google Sheets for the access gate.
  if (db && event.id && sheetScore) {
    const { teamAHp, teamBHp } = remainingTitanHpFromSources(event, sheetScore);
    const teamADmg = Number(sheetScore.team_a_damage);
    const teamBDmg = Number(sheetScore.team_b_damage);
    try {
      await db
        .prepare(
          `UPDATE seasonal_events
           SET status = 'ended',
               team_a_hp = ?,
               team_b_hp = ?,
               team_a_damage = COALESCE(?, team_a_damage),
               team_b_damage = COALESCE(?, team_b_damage),
               updated_at = datetime('now')
           WHERE id = ? AND status != 'ended'`,
        )
        .bind(
          teamAHp,
          teamBHp,
          Number.isFinite(teamADmg) ? teamADmg : null,
          Number.isFinite(teamBDmg) ? teamBDmg : null,
          event.id,
        )
        .run();
    } catch (e) {
      console.warn('Failed to persist seasonal ended state to D1:', e);
    }
  }
  return true;
}

/**
 * Enforces server-side read access for seasonal endpoints.
 *
 * Precedence — the order of these two checks is the whole contract, do not swap them:
 *
 * 1. An explicit `admiral` visibility scope wins, ended or not. It is the staff kill switch for
 *    the seasonal page, so callers must be authenticated and hold an admiral+ staff rank (via
 *    RBAC role) or be super admin. The rank path keeps this aligned with the frontend gate so
 *    ranked Marshals/Admirals without an admin permission are not blocked. Checking `eventEnded`
 *    first (as this used to) silently made the lock a no-op the moment a titan died.
 * 2. Otherwise, once the event has ended, any signed-in user may read (Results page). This
 *    branch deliberately drops the clan_members/RBAC requirement: the site shell is already
 *    auth-gated, and an earlier membership check here 403'd general members whenever D1 HP was
 *    stale. Keep it below the admiral gate, not above it.
 *
 * Member-scoped live events stay open to anonymous readers, as before.
 *
 * @param {Request} request
 * @param {Record<string, unknown>} env
 * @param {Record<string, unknown> | null} event
 * @param {D1Database} [db]
 * @returns {Promise<{allowed: true} | {allowed: false, status: number, message: string}>}
 */
export async function requireSeasonalReadAccess(request, env, event, db) {
  const visibilityScope = normalizeSeasonalVisibilityScope(event?.seasonal_visibility_scope);
  const eventEnded = await resolveSeasonalEventEndedByHp(event, db);

  // An explicit admiral lock wins whether or not the event has ended — this is how staff take
  // the seasonal page away from general members. Must stay ABOVE the eventEnded relaxation.
  if (visibilityScope === 'admiral') {
    const user = await getAuthUser(request, env);
    if (!user) {
      return { allowed: false, status: 401, message: 'Not authenticated' };
    }
    if (!(await viewerHasAdmiralPlusAccess(user, env))) {
      // Seasonal team members may see a locked event (e.g. a delve they are staffing).
      const perms = await getUserPermissions(user.discord_id, env);
      if (!perms?.includes?.('is_seasonal_team_member')) {
        return { allowed: false, status: 403, message: 'Forbidden' };
      }
    }
    return { allowed: true };
  }

  // Post-event Results under member scope: signed-in is sufficient. No clan_members/RBAC check
  // here on purpose — it was 403'ing general members whenever D1 HP was stale.
  if (eventEnded) {
    const user = await getAuthUser(request, env);
    if (!user) {
      return { allowed: false, status: 401, message: 'Not authenticated' };
    }
  }

  return { allowed: true };
}
