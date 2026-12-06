/**
 * Helpers shared by the clan route files: once-per-isolate schema init (ensureClanTables), the
 * seasonal staff gate (canManageSeasonalIntegration), RSN and rank-icon keys. No routes here.
 */

import { isSuperAdmin } from '../../utils/auth.js';
import { initClanTables } from '../../db/init.js';

/**
 * Schema init runs ~30 CREATE/ALTER DDL statements and MUST NOT run on every request: at scale that
 * DDL write flood saturates D1 and stalls every query (requests were observed hanging 15–54s under
 * load). Memoize it so it runs at most once per isolate; on failure the memo is cleared so the next
 * caller retries. Idempotent CREATE IF NOT EXISTS means the once-per-isolate guarantee is safe.
 * @type {Promise<void>|null}
 */
let clanTablesReady = false;

/**
 * Ensures the clan/seasonal D1 schema exists, at most once per isolate. See {@link clanTablesReady}.
 * @param {D1Database} db EVENT_TRACK_DB binding.
 * @returns {Promise<void>}
 */
/** The one path cached ahead of the schema check; see handleClanRoutes. */
export const SEASONAL_VISIBILITY_PATH = '/clan/seasonal-event/visibility';

/** Cache key for {@link SEASONAL_VISIBILITY_PATH}. Same answer for everyone. */
export function seasonalVisibilityCacheKey() {
  return new Request('https://seasonal-visibility.internal/v1');
}

export async function ensureClanTables(db) {
  // Share a done flag, never the in-flight promise: if the request that started the DDL is cancelled
  // (client gone), its D1 calls are cancelled too and every request awaiting that promise hangs
  // forever. Concurrent cold requests each run the idempotent DDL instead.
  if (clanTablesReady) return;
  await initClanTables(db);
  clanTablesReady = true;
}

/**
 * Whether the caller may read/write seasonal integration settings (sheet, relays, visibility).
 *
 * @param {object} env
 * @param {{ discord_id?: string }} user
 * @param {string[]} permissions
 * @returns {boolean}
 */
export function canManageSeasonalIntegration(env, user, permissions) {
  if (isSuperAdmin(user.discord_id, env)) return true;
  return (
    permissions.includes('manage_osrs') ||
    permissions.includes('manage_users') ||
    permissions.includes('view_admin') ||
    permissions.includes('is_seasonal_team_member')
  );
}

/**
 * Normalizes an arbitrary rank label/icon value into a slug matching the rank icon filenames
 * (lowercase, spaces/underscores collapsed to dashes, non-alphanumerics stripped).
 *
 * @param {unknown} value Raw icon key, rank name, or id.
 * @returns {string} Sanitized icon key, or 'dragon' when nothing usable remains.
 */
export function normalizeRankIconKey(value) {
  return (
    String(value || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, '-')
      .replace(/_/g, '-')
      .replace(/[^a-z0-9-]/g, '') || 'dragon'
  );
}

/**
 * Normalizes an RSN into a stable comparison key (lowercased, underscores treated as spaces,
 * whitespace collapsed, non-alphanumeric stripped) so display/spelling variants match. Also reused
 * as an item-name key for the resource icon lookup.
 *
 * @param {unknown} value Raw RSN or item name.
 * @returns {string} Normalized key.
 */
export function normalizeRsnKey(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[^a-z0-9 ]/g, '')
    .trim();
}
