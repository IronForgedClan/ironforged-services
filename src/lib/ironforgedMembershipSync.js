/**
 * Applies the mirrored Iron Forged roster to AUTH_DB users and roles and to EVENT_TRACK_DB
 * clan_members. Called by the mirror cron (lib/ironforgedMirror.js) and staff sync routes.
 *
 * It only grants or revokes the roles in IF_MANAGED_ROLE_IDS; app roles and manual grants stay.
 */

/** Roles this sync may grant or revoke. Everything else is left alone. */
export const IF_MANAGED_ROLE_IDS = new Set([
  'member',
  'prospect',
  'staff',
  'admirals',
  'owners',
  'marshal',
  'brigadier',
  // Retired role id: listed so the sync revokes it wherever it is still held.
  'ironforged_member',
]);

/**
 * Never grant/revoke via IF membership sync.
 * Team workspace roles are Discord/User-Management owned (not IF-managed), so they are
 * already left alone by IF sync without being listed here.
 */
export const IF_PROTECTED_ROLE_IDS = new Set(['super_admin', 'developer']);

/**
 * IF API `role` string (lowercased) → RBAC role id.
 * Unmapped values (Member) grant no extra org role.
 */
const IF_ROLE_TO_RBAC = {
  staff: 'staff',
  moderator: 'staff',
  moderators: 'staff',
  owners: 'owners',
  owner: 'owners',
  marshal: 'marshal',
  marshals: 'marshal',
  brigadier: 'brigadier',
  brigadiers: 'brigadier',
  admiral: 'admirals',
  admirals: 'admirals',
  leadership: 'admirals',
};

const CHUNK_SIZE = 50;
const GRANTED_BY = 'ironforged-sync';

/**
 * @param {string|null|undefined} ifRole
 * @returns {string|null}
 */
export function mapIronforgedRoleToRbac(ifRole) {
  const key = String(ifRole || '')
    .trim()
    .toLowerCase();
  if (!key || key === 'member') return null;
  return IF_ROLE_TO_RBAC[key] || null;
}

/**
 * Desired managed role set for one IF member row.
 * @param {{ is_prospect?: number|boolean, role?: string|null }} row
 * @returns {Set<string>}
 */
function desiredManagedRolesForMember(row) {
  const desired = new Set();
  if (row.is_prospect) {
    desired.add('prospect');
  } else {
    desired.add('member');
  }
  const org = mapIronforgedRoleToRbac(row.role);
  if (org) desired.add(org);
  return desired;
}

/**
 * @param {D1Database} authDb
 * @param {string[]} discordIds
 * @returns {Promise<Map<string, Set<string>>>}
 */
async function loadRolesByUser(authDb, discordIds) {
  const map = new Map();
  for (let i = 0; i < discordIds.length; i += CHUNK_SIZE) {
    const chunk = discordIds.slice(i, i + CHUNK_SIZE);
    if (!chunk.length) continue;
    const placeholders = chunk.map(() => '?').join(', ');
    const { results } = await authDb
      .prepare(
        `SELECT discord_id, role_id FROM rbac_user_roles WHERE discord_id IN (${placeholders})`,
      )
      .bind(...chunk)
      .all();
    for (const row of results || []) {
      const id = String(row.discord_id);
      if (!map.has(id)) map.set(id, new Set());
      map.get(id).add(String(row.role_id));
    }
  }
  return map;
}

/**
 * Reconcile AUTH + clan_members from the current ironforged_members mirror.
 *
 * @param {Record<string, any>} env
 * @param {{ deactivateMissing?: boolean }} [opts]
 * @returns {Promise<object>}
 */
export async function applyIronforgedMembershipSync(env, opts = {}) {
  const authDb = env.AUTH_DB;
  const eventDb = env.EVENT_TRACK_DB;
  if (!authDb || !eventDb) {
    return { skipped: true, reason: 'missing_db' };
  }

  const deactivateMissing = opts.deactivateMissing !== false;
  const started = Date.now();

  const { results: roleRows } = await authDb.prepare('SELECT id FROM rbac_roles').all();
  const existingRoleIds = new Set((roleRows || []).map((r) => String(r.id)));

  const { results: members } = await eventDb
    .prepare(
      `SELECT id, discord_id, nickname, role, rank, is_prospect, is_banned, is_blacklisted
       FROM ironforged_members`,
    )
    .all();

  /** @type {{ discordId: string, nickname: string, rank: string, desired: Set<string> }[]} */
  const targets = [];
  let skippedNoDiscord = 0;
  let skippedInvalidDiscord = 0;

  for (const row of members || []) {
    const discordId = row.discord_id != null ? String(row.discord_id).trim() : '';
    if (!discordId) {
      skippedNoDiscord += 1;
      continue;
    }
    if (!/^\d{17,20}$/.test(discordId)) {
      skippedInvalidDiscord += 1;
      continue;
    }
    const nickname = String(row.nickname || '').trim();
    if (!nickname) continue;

    const desired = desiredManagedRolesForMember(row);
    for (const roleId of [...desired]) {
      if (!existingRoleIds.has(roleId)) desired.delete(roleId);
    }

    targets.push({
      discordId,
      nickname,
      rank: String(row.rank || '').trim() || 'member',
      desired,
    });
  }

  const activeDiscordIds = new Set(targets.map((t) => t.discordId));
  const currentRolesByUser = await loadRolesByUser(
    authDb,
    targets.map((t) => t.discordId),
  );

  let upsertedUsers = 0;
  let clanUpserts = 0;
  let rolesAdded = 0;
  let rolesRemoved = 0;

  for (const target of targets) {
    const { discordId, nickname, rank, desired } = target;

    await authDb
      .prepare(
        `INSERT OR IGNORE INTO users (discord_id, username, global_name, rsn, created_at, updated_at)
         VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))`,
      )
      .bind(discordId, nickname, nickname, nickname)
      .run();

    await authDb
      .prepare(
        `UPDATE users
         SET rsn = ?, updated_at = datetime('now')
         WHERE discord_id = ?`,
      )
      .bind(nickname, discordId)
      .run();
    upsertedUsers += 1;

    await eventDb
      .prepare(
        `INSERT INTO clan_members (discord_id, rsn, display_name, rank, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, datetime('now'), datetime('now'))
         ON CONFLICT(discord_id) DO UPDATE SET
           rsn = excluded.rsn,
           display_name = excluded.display_name,
           rank = excluded.rank,
           is_active = 1,
           updated_at = datetime('now')`,
      )
      .bind(discordId, nickname, nickname, rank)
      .run();
    clanUpserts += 1;

    const currentRoles = currentRolesByUser.get(discordId) || new Set();

    for (const roleId of desired) {
      if (currentRoles.has(roleId)) continue;
      if (IF_PROTECTED_ROLE_IDS.has(roleId)) continue;
      await authDb
        .prepare(
          `INSERT OR IGNORE INTO rbac_user_roles (discord_id, role_id, granted_by, granted_at)
           VALUES (?, ?, ?, datetime('now'))`,
        )
        .bind(discordId, roleId, GRANTED_BY)
        .run();
      rolesAdded += 1;
    }

    for (const roleId of currentRoles) {
      if (IF_PROTECTED_ROLE_IDS.has(roleId)) continue;
      if (!IF_MANAGED_ROLE_IDS.has(roleId)) continue;
      if (desired.has(roleId)) continue;
      await authDb
        .prepare('DELETE FROM rbac_user_roles WHERE discord_id = ? AND role_id = ?')
        .bind(discordId, roleId)
        .run();
      rolesRemoved += 1;
    }
  }

  let deactivated = 0;
  let departedRolesRemoved = 0;
  if (deactivateMissing) {
    const { results: activeClan } = await eventDb
      .prepare('SELECT discord_id FROM clan_members WHERE is_active = 1')
      .all();

    const departedIds = (activeClan || [])
      .map((r) => String(r.discord_id || '').trim())
      .filter((id) => id && !activeDiscordIds.has(id));

    const departedRoles = await loadRolesByUser(authDb, departedIds);

    for (const discordId of departedIds) {
      await eventDb
        .prepare(
          `UPDATE clan_members
           SET is_active = 0, updated_at = datetime('now')
           WHERE discord_id = ?`,
        )
        .bind(discordId)
        .run();
      deactivated += 1;

      const currentRoles = departedRoles.get(discordId) || new Set();
      for (const roleId of currentRoles) {
        if (IF_PROTECTED_ROLE_IDS.has(roleId)) continue;
        if (!IF_MANAGED_ROLE_IDS.has(roleId)) continue;
        await authDb
          .prepare('DELETE FROM rbac_user_roles WHERE discord_id = ? AND role_id = ?')
          .bind(discordId, roleId)
          .run();
        departedRolesRemoved += 1;
      }
    }
  }

  const summary = {
    ok: true,
    ms: Date.now() - started,
    mirrored: (members || []).length,
    activeDiscordIds: activeDiscordIds.size,
    upsertedUsers,
    clanUpserts,
    rolesAdded,
    rolesRemoved,
    deactivated,
    departedRolesRemoved,
    skippedNoDiscord,
    skippedInvalidDiscord,
  };
  console.log('[ironforged-membership-sync]', JSON.stringify(summary));
  return summary;
}

/**
 * Apply IF mirror → users/RBAC/clan_members for a single Discord id.
 *
 * @param {object} env
 * @param {string} discordId
 * @returns {Promise<object>}
 */
export async function applyIronforgedMembershipSyncForUser(env, discordId) {
  const authDb = env.AUTH_DB;
  const eventDb = env.EVENT_TRACK_DB;
  const id = String(discordId || '').trim();
  if (!authDb || !eventDb) {
    return { skipped: true, reason: 'missing_db' };
  }
  if (!/^\d{17,20}$/.test(id)) {
    return { ok: false, error: 'Invalid discord_id' };
  }

  const { results: roleRows } = await authDb.prepare('SELECT id FROM rbac_roles').all();
  const existingRoleIds = new Set((roleRows || []).map((r) => String(r.id)));

  const row = await eventDb
    .prepare(
      `SELECT id, discord_id, nickname, role, rank, is_prospect, is_banned, is_blacklisted
       FROM ironforged_members
       WHERE discord_id = ?
       LIMIT 1`,
    )
    .bind(id)
    .first();

  if (!row) {
    return { ok: false, error: 'Member not found in Iron Forged mirror', discordId: id };
  }

  const nickname = String(row.nickname || '').trim();
  if (!nickname) {
    return { ok: false, error: 'Mirrored member has no nickname', discordId: id };
  }

  const desired = desiredManagedRolesForMember(row);
  for (const roleId of [...desired]) {
    if (!existingRoleIds.has(roleId)) desired.delete(roleId);
  }
  const rank = String(row.rank || '').trim() || 'member';

  await authDb
    .prepare(
      `INSERT OR IGNORE INTO users (discord_id, username, global_name, rsn, created_at, updated_at)
       VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))`,
    )
    .bind(id, nickname, nickname, nickname)
    .run();

  await authDb
    .prepare(
      `UPDATE users
       SET rsn = ?, updated_at = datetime('now')
       WHERE discord_id = ?`,
    )
    .bind(nickname, id)
    .run();

  await eventDb
    .prepare(
      `INSERT INTO clan_members (discord_id, rsn, display_name, rank, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, datetime('now'), datetime('now'))
       ON CONFLICT(discord_id) DO UPDATE SET
         rsn = excluded.rsn,
         display_name = excluded.display_name,
         rank = excluded.rank,
         is_active = 1,
         updated_at = datetime('now')`,
    )
    .bind(id, nickname, nickname, rank)
    .run();

  const rolesByUser = await loadRolesByUser(authDb, [id]);
  const currentRoles = rolesByUser.get(id) || new Set();
  let rolesAdded = 0;
  let rolesRemoved = 0;

  for (const roleId of desired) {
    if (currentRoles.has(roleId)) continue;
    if (IF_PROTECTED_ROLE_IDS.has(roleId)) continue;
    await authDb
      .prepare(
        `INSERT OR IGNORE INTO rbac_user_roles (discord_id, role_id, granted_by, granted_at)
         VALUES (?, ?, ?, datetime('now'))`,
      )
      .bind(id, roleId, GRANTED_BY)
      .run();
    rolesAdded += 1;
  }

  for (const roleId of currentRoles) {
    if (IF_PROTECTED_ROLE_IDS.has(roleId)) continue;
    if (!IF_MANAGED_ROLE_IDS.has(roleId)) continue;
    if (desired.has(roleId)) continue;
    await authDb
      .prepare('DELETE FROM rbac_user_roles WHERE discord_id = ? AND role_id = ?')
      .bind(id, roleId)
      .run();
    rolesRemoved += 1;
  }

  return {
    ok: true,
    discordId: id,
    nickname,
    rank,
    rolesAdded,
    rolesRemoved,
    desiredRoles: [...desired],
  };
}
