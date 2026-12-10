/**
 * Roster rank -> RBAC role mapping, shared by staging "preview as" (lib/preview.js) and the staff
 * Users page rank/role mismatch (routes/auth/users.js).
 */

/** rank name -> rbac_roles.id, lowest to highest. */
export const RANK_ROLE = {
  member: 'member',
  staff: 'staff',
  brigadier: 'brigadier',
  admiral: 'admirals',
  marshal: 'marshal',
  deputy_owner: 'owners',
  owner: 'owners',
};

/** Roles the mapping speaks for; anything else a user holds (team roles, developer) is manual. */
const COVERED_ROLES = new Set(Object.values(RANK_ROLE));

/**
 * Compare a roster rank with the roles a user holds.
 *
 * @param {string|null|undefined} rank - Roster rank (clan_members.rank), any case.
 * @param {string[]} roleIds - rbac_roles.id values the user holds.
 * @returns {{missing: string[], extra: string[]}|null} Null when the rank is absent or unmapped.
 */
export function computeRankMismatch(rank, roleIds) {
  const key = String(rank || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
  if (!Object.hasOwn(RANK_ROLE, key)) return null;
  // The roster sync grants `member` to every non-prospect on top of the org role.
  const implied = new Set([RANK_ROLE[key], 'member']);
  const held = new Set(roleIds);
  return {
    missing: [...implied].filter((id) => !held.has(id)),
    extra: [...held].filter((id) => COVERED_ROLES.has(id) && !implied.has(id)),
  };
}
