/**
 * The active seasonal event row, its read-visibility gate (requireSeasonalReadAccess) and whether it
 * has ended (isSeasonalEventEnded). Used by the seasonal, Delve and sign-up routes and the plugin libs; no routes here.
 */

import { getAuthUser, getUserPermissions } from '../../utils/auth.js';
import { viewerHasAdmiralPlusAccess } from '../../lib/staffRank.js';
import { isDelveEnded } from '../../lib/delve.js';

/**
 * The event staff are working on: active first, then a draft being set up, then the most recently
 * updated ended one (so post-event Results still resolve).
 *
 * @param {D1Database} db The EVENT_TRACK_DB binding.
 * @returns {Promise<Record<string, any>|null>} The event row, or null when none exists.
 */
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

/**
 * Whether the event is over: a Delve event when its end time has passed, any other event once
 * staff mark it ended.
 *
 * @param {Record<string, unknown> | null | undefined} event
 * @returns {boolean}
 */
export function isSeasonalEventEnded(event) {
  if (!event) return false;
  if (event.event_type === 'delve') return isDelveEnded(event, Date.now());
  return ['ended', 'complete', 'completed'].includes(
    String(event.status || '')
      .trim()
      .toLowerCase(),
  );
}

/**
 * Enforces server-side read access for seasonal endpoints.
 *
 * Precedence — the order of these two checks is the whole contract, do not swap them:
 *
 * 1. An explicit `admiral` visibility scope wins, ended or not. It is the staff kill switch for
 *    the seasonal page, so callers must be signed in and hold an admiral+ rank (via RBAC role),
 *    be super admin, or hold is_seasonal_team_member. The rank path matches the site's gate, so
 *    ranked Marshals/Admirals without an admin permission are not blocked. Checking `eventEnded`
 *    first would make the lock a no-op once the event ends.
 * 2. Otherwise, once the event has ended, any signed-in user may read (Results page). There is
 *    deliberately no clan_members/RBAC check: the site shell is already sign-in gated, and such a
 *    check would 403 general members on the Results page.
 *
 * Member-scoped live events stay open to anonymous readers.
 *
 * @param {Request} request
 * @param {Record<string, unknown>} env
 * @param {Record<string, unknown> | null} event
 * @returns {Promise<{allowed: true} | {allowed: false, status: number, message: string}>}
 */
export async function requireSeasonalReadAccess(request, env, event) {
  const visibilityScope = normalizeSeasonalVisibilityScope(event?.seasonal_visibility_scope);
  const eventEnded = isSeasonalEventEnded(event);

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

  // Post-event Results under member scope: signed-in is sufficient (see the JSDoc above).
  if (eventEnded) {
    const user = await getAuthUser(request, env);
    if (!user) {
      return { allowed: false, status: 401, message: 'Not authenticated' };
    }
  }

  return { allowed: true };
}
