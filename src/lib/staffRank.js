/**
 * Staff rank gates shared by clan / seasonal / John Ironforged routes.
 *
 * Admiral+ mirrors the frontend `hasStaffRankAtLeast('admiral')` check:
 * rank (role id/name) or super-admin only — RBAC *permissions* like
 * `manage_osrs` must not bypass the rank gate.
 */

import { getUserPermissions, getUserRoles, isSuperAdmin } from '../utils/auth.js';

/** Role ids / names that count as admiral or higher (case-insensitive). */
export const ADMIRAL_PLUS_ROLE_IDENTIFIERS = new Set([
  'owner',
  'owners',
  'deputy owner',
  'deputy_owner',
  'marshal',
  'marshall',
  'marshals',
  'admiral',
  'admirals',
]);

/**
 * @param {{ id?: string, name?: string } | null | undefined} role
 * @returns {boolean}
 */
export function roleIsAdmiralPlus(role) {
  if (!role) return false;
  const id = String(role.id || '')
    .trim()
    .toLowerCase();
  const name = String(role.name || '')
    .trim()
    .toLowerCase();
  return ADMIRAL_PLUS_ROLE_IDENTIFIERS.has(id) || ADMIRAL_PLUS_ROLE_IDENTIFIERS.has(name);
}

/**
 * Pure rank check against an already-loaded role list.
 *
 * @param {Array<{ id?: string, name?: string }>} roles
 * @returns {boolean}
 */
export function hasAdmiralPlusRank(roles) {
  return (roles || []).some((role) => roleIsAdmiralPlus(role));
}

/**
 * Whether the viewer may access admiral-scoped clan/seasonal surfaces.
 * Super-admin (SUPER_ADMIN_IDS) or admiral+ RBAC rank only.
 *
 * @param {{ discord_id?: string } | null | undefined} user
 * @param {Record<string, unknown>} env
 * @returns {Promise<boolean>}
 */
export async function viewerHasAdmiralPlusAccess(user, env) {
  if (!user?.discord_id) return false;
  if (isSuperAdmin(user.discord_id, env)) return true;
  const roles = await getUserRoles(user.discord_id, env);
  return hasAdmiralPlusRank(roles);
}

/** Brigadier and every rank above it (role id/name, case-insensitive). */
const BRIGADIER_PLUS_ROLE_IDENTIFIERS = new Set([
  ...ADMIRAL_PLUS_ROLE_IDENTIFIERS,
  'brigadier',
  'brigadiers',
]);

/**
 * @param {Array<{ id?: string, name?: string }>} roles
 * @returns {boolean} Whether any role is brigadier or higher.
 */
export function hasBrigadierPlusRank(roles) {
  return (roles || []).some((role) =>
    [role?.id, role?.name].some((v) =>
      BRIGADIER_PLUS_ROLE_IDENTIFIERS.has(
        String(v || '')
          .trim()
          .toLowerCase(),
      ),
    ),
  );
}

const EVENTS_TEAM_ROLE_IDENTIFIERS = new Set(['events team', 'events_team']);

/**
 * Event Photos (homepage slider) access: brigadier+ rank AND Events Team at every rank, or super-admin.
 * The `is_events_team_member` permission counts toward the team only; nothing stands in for rank.
 *
 * @param {{ discord_id?: string } | null | undefined} user
 * @param {Record<string, unknown>} env
 * @returns {Promise<boolean>}
 */
export async function viewerHasEventsPhotoAccess(user, env) {
  if (!user?.discord_id) return false;
  if (isSuperAdmin(user.discord_id, env)) return true;
  const roles = await getUserRoles(user.discord_id, env);
  if (!hasBrigadierPlusRank(roles)) return false;
  const onTeamByRole = roles.some((r) =>
    [r?.id, r?.name].some((v) =>
      EVENTS_TEAM_ROLE_IDENTIFIERS.has(
        String(v || '')
          .trim()
          .toLowerCase(),
      ),
    ),
  );
  if (onTeamByRole) return true;
  const perms = await getUserPermissions(user.discord_id, env);
  return Boolean(perms?.includes?.('is_events_team_member'));
}
