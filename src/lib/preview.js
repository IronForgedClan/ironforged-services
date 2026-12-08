/**
 * Staging "preview as": a super admin's site sends X-Preview-As and the API acts as that identity
 * (a member, logged out, or a rank). applyPreview runs at the Worker entry and puts the result
 * on env.PREVIEW; auth.js reads it. Never active outside staging or for a non-super-admin.
 */

import { getAuthUser, isSuperAdmin } from '../utils/auth.js';

/** rank name -> rbac_roles.id, lowest to highest. */
const RANK_ROLE = {
  member: 'member',
  staff: 'staff',
  brigadier: 'brigadier',
  admiral: 'admirals',
  marshal: 'marshal',
  deputy_owner: 'owners',
  owner: 'owners',
};

/** Header flag -> rbac_roles.id; `events` keeps its original spelling so stored previews still parse. */
const FLAG_ROLE = {
  events: 'events_team',
  pvm_mentor: 'pvm_mentor_team',
  seasonal: 'seasonal_team',
  discord: 'discord_team',
  recruitment: 'recruitment_team',
  web_admin: 'developer',
};

/** Auth routes that must act on the real session, so logging out never revokes the target's. */
const SKIP_PATHS = new Set(['/auth/login', '/auth/callback', '/auth/logout']);

/**
 * @param {string|null} value - Raw X-Preview-As header.
 * @returns {{kind:'member',targetDiscordId:string}|{kind:'logged-out'}|{kind:'rank',rank:string,roleIds:string[],teamSlot:number|null}|null}
 *   Null when missing or malformed.
 */
export function parsePreviewHeader(value) {
  if (!value) return null;
  if (value === 'logged-out') return { kind: 'logged-out' };
  if (value.startsWith('member:')) {
    const targetDiscordId = value.slice('member:'.length);
    return /^\d+$/.test(targetDiscordId) ? { kind: 'member', targetDiscordId } : null;
  }
  if (value.startsWith('rank:')) {
    const [rank, ...flags] = value.slice('rank:'.length).split(';');
    if (!Object.hasOwn(RANK_ROLE, rank)) return null;
    const roleIds = [RANK_ROLE[rank]];
    let teamSlot = null;
    const seen = new Set();
    for (const flag of flags) {
      if (Object.hasOwn(FLAG_ROLE, flag)) {
        if (seen.has(flag)) return null;
        seen.add(flag);
        roleIds.push(FLAG_ROLE[flag]);
      } else if (/^team=\d+$/.test(flag)) teamSlot = Number(flag.slice('team='.length));
      else return null;
    }
    return { kind: 'rank', rank, roleIds, teamSlot };
  }
  return null;
}

/**
 * @param {Request} request
 * @param {object} env
 * @returns {Promise<object>} env unchanged, or a copy with env.PREVIEW set.
 */
export async function applyPreview(request, env) {
  const as = request.headers.get('X-Preview-As');
  if (!as || env.ENVIRONMENT !== 'staging') return env;
  if (SKIP_PATHS.has(new URL(request.url).pathname)) return env;
  const parsed = parsePreviewHeader(as);
  if (!parsed) return env;

  const real = await getAuthUser(request, env);
  if (!real || !isSuperAdmin(real.discord_id, env)) return env;
  return { ...env, PREVIEW: { as, realDiscordId: real.discord_id, ...parsed } };
}
