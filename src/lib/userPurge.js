/**
 * Site-login purge, shared by the Discord import (guest/applicant cleanup) and the staff
 * "purge off-roster logins" route. Logins are auto-created on Discord sign-in, so a purged
 * person who signs in again returns as a fresh account with no roles.
 */

import { normalizeRsnKey } from './ironforgedApi.js';
import { isSuperAdmin } from '../utils/auth.js';

/** App-only roles a purge never touches (manual grants such as Super Admin survive). */
export const PROTECTED_ROLE_IDS = new Set(['super_admin', 'developer', 'seasonal_team']);

/** Roles that do not count as staff access: a login holding only these may be purged. */
const PLAIN_ROLE_IDS = new Set(['member', 'prospect', 'guest', 'applicant']);

const CHUNK = 90;

/**
 * Deletes one person's site account: sessions (so a live JWT stops resolving in getAuthUser,
 * which requires the session row), roles, the users row and any clan_members row.
 *
 * @param {object} env
 * @param {string} discordId
 * @returns {Promise<void>}
 */
export async function purgeUserAccount(env, discordId) {
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare('DELETE FROM sessions WHERE discord_id = ?').bind(discordId),
    env.AUTH_DB.prepare('DELETE FROM rbac_user_roles WHERE discord_id = ?').bind(discordId),
    env.AUTH_DB.prepare('DELETE FROM users WHERE discord_id = ?').bind(discordId),
  ]);
  await env.EVENT_TRACK_DB.prepare('DELETE FROM clan_members WHERE discord_id = ?')
    .bind(discordId)
    .run();
}

/**
 * Everyone the clan roster knows, from both the live table and the Iron Forged mirror.
 * A person counts as on the roster by Discord id OR by RSN key, because a roster entry can lack
 * a Discord link.
 *
 * @param {object} env
 * @returns {Promise<{ids: Set<string>, keys: Set<string>}>}
 */
export async function loadRoster(env) {
  const ids = new Set();
  const keys = new Set();
  const { results: live } = await env.EVENT_TRACK_DB.prepare(
    'SELECT discord_id, rsn FROM clan_members WHERE is_active = 1',
  ).all();
  for (const r of live || []) {
    if (r.discord_id) ids.add(String(r.discord_id));
    if (r.rsn) keys.add(normalizeRsnKey(r.rsn));
  }
  const { results: mirror } = await env.EVENT_TRACK_DB.prepare(
    'SELECT discord_id, rsn_key FROM ironforged_members',
  ).all();
  for (const r of mirror || []) {
    if (r.discord_id) ids.add(String(r.discord_id));
    if (r.rsn_key) keys.add(normalizeRsnKey(r.rsn_key));
  }
  keys.delete('');
  return { ids, keys };
}

/**
 * @param {{discord_id: string, rsn?: string|null}} user
 * @param {{ids: Set<string>, keys: Set<string>}} roster
 * @returns {boolean}
 */
export function isOnRoster(user, roster) {
  return roster.ids.has(String(user.discord_id)) || roster.keys.has(normalizeRsnKey(user.rsn));
}

/**
 * Purges (or, with dryRun, only classifies) the given logins. The server decides eligibility;
 * the caller's list is only a set of candidates.
 *
 * @param {object} env
 * @param {string[]} discordIds
 * @param {boolean} dryRun
 * @returns {Promise<{purged: object[], skipped: {discordId: string, reason: string}[]}>}
 */
export async function purgeOffRoster(env, discordIds, dryRun) {
  const roster = await loadRoster(env);
  const purged = [];
  const skipped = [];
  for (let i = 0; i < discordIds.length; i += CHUNK) {
    const chunk = discordIds.slice(i, i + CHUNK);
    const marks = chunk.map(() => '?').join(', ');
    const { results: users } = await env.AUTH_DB.prepare(
      `SELECT discord_id, username, global_name, rsn FROM users WHERE discord_id IN (${marks})`,
    )
      .bind(...chunk)
      .all();
    const { results: roleRows } = await env.AUTH_DB.prepare(
      `SELECT discord_id, role_id FROM rbac_user_roles WHERE discord_id IN (${marks})`,
    )
      .bind(...chunk)
      .all();
    const rolesBy = new Map();
    for (const r of roleRows || []) {
      const id = String(r.discord_id);
      rolesBy.set(id, [...(rolesBy.get(id) || []), String(r.role_id)]);
    }
    const byId = new Map((users || []).map((u) => [String(u.discord_id), u]));

    for (const discordId of chunk) {
      const u = byId.get(discordId);
      const roles = rolesBy.get(discordId) || [];
      let reason = null;
      if (!u) reason = 'no site login';
      else if (isSuperAdmin(discordId, env)) reason = 'super admin';
      else if (roles.some((r) => PROTECTED_ROLE_IDS.has(r))) reason = 'holds a protected role';
      else if (roles.some((r) => !PLAIN_ROLE_IDS.has(r))) reason = 'holds a staff or team role';
      else if (isOnRoster(u, roster)) reason = 'on the clan roster';
      if (reason) {
        skipped.push({ discordId, reason });
        continue;
      }
      if (!dryRun) await purgeUserAccount(env, discordId);
      purged.push({
        discordId,
        username: u.username,
        globalName: u.global_name ?? null,
        rsn: u.rsn ?? null,
      });
    }
  }
  return { purged, skipped };
}
