/**
 * Staff user admin under /auth/admin, for the site's staff Users page. All need sign-in.
 * - GET /auth/admin/users, GET /auth/admin/roles, POST /auth/admin/users/import-discord-bulk,
 *   POST /auth/admin/users/purge-off-roster: manage_users
 * - GET /auth/admin/ironforged/sync-status: manage_users or view_admin
 * - POST /auth/admin/ironforged/sync, /sync-user, /sync-membership: manage_users
 * - Any other /auth/admin path first needs view_admin, manage_users or manage_roles (else 403), then:
 *   POST /auth/admin/users, PATCH /auth/admin/users/:id, POST /auth/admin/users/:id/ban: manage_users,
 *   and the target must be within the caller's grant ceiling (canActOnUser) for PATCH and ban;
 *   GET /auth/admin/users/:id/audit: manage_users; GET /auth/admin/user-roles/:id: no further check;
 *   POST/DELETE /auth/admin/user-roles: manage_users, the role and target within the caller's
 *   ceiling, and never a rank the Iron Forged sync owns or super_admin (SUPER_ADMIN_IDS only).
 * Super admins pass every permission check.
 */

import { json, error } from '../../utils/response.js';
import { initClanTables } from '../../db/init.js';
import {
  canActOnUser,
  getAuthUser,
  getRolePermissions,
  getUserPermissions,
  getUserRoles,
  isSuperAdmin,
  logActivity,
} from '../../utils/auth.js';
import { computeRankMismatch } from '../../lib/rankRoles.js';
import { IF_MANAGED_ROLE_IDS } from '../../lib/ironforgedMembershipSync.js';
import {
  PROTECTED_ROLE_IDS,
  isOnRoster,
  loadRoster,
  purgeOffRoster,
  purgeUserAccount,
} from '../../lib/userPurge.js';

/** Staff user-admin routes. Returns null when no route here matches. */
export async function handleUserAdminRoutes(request, env, url) {
  const { method } = request;

  // =========================================================================
  // ADMIN ENDPOINTS
  // =========================================================================

  // GET /auth/admin/users - List all users with their roles
  if (method === 'GET' && url.pathname === '/auth/admin/users') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    if (!isSuperAdmin(user.discord_id, env)) {
      const permissions = await getUserPermissions(user.discord_id, env);
      if (!permissions.includes('manage_users')) {
        return error('Forbidden', 403);
      }
    }

    const limit = Math.min(parseInt(url.searchParams.get('limit')) || 100, 500);
    const offset = parseInt(url.searchParams.get('offset')) || 0;

    const { results: users } = await env.AUTH_DB.prepare(
      `
      SELECT id, discord_id, username, global_name, avatar, rsn, is_banned, created_at,
        last_login_at, login_count
      FROM users ORDER BY created_at DESC LIMIT ? OFFSET ?
    `,
    )
      .bind(limit, offset)
      .all();

    const usersList = users || [];
    const rolesByDiscordId = new Map();
    const userDiscordIds = usersList.map((entry) => String(entry.discord_id)).filter(Boolean);

    // Query role assignments in chunks to avoid a per-user N+1 query pattern.
    const CHUNK_SIZE = 100;
    for (let i = 0; i < userDiscordIds.length; i += CHUNK_SIZE) {
      const chunk = userDiscordIds.slice(i, i + CHUNK_SIZE);
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => '?').join(', ');
      const { results: roleRows } = await env.AUTH_DB.prepare(
        `
        SELECT ur.discord_id, r.id, r.name, r.color, r.priority, r.is_default
        FROM rbac_user_roles ur
        JOIN rbac_roles r ON r.id = ur.role_id
        WHERE ur.discord_id IN (${placeholders})
        ORDER BY r.priority DESC
      `,
      )
        .bind(...chunk)
        .all();

      for (const row of roleRows || []) {
        const discordId = String(row.discord_id);
        if (!rolesByDiscordId.has(discordId)) {
          rolesByDiscordId.set(discordId, []);
        }
        rolesByDiscordId.get(discordId).push({
          id: row.id,
          name: row.name,
          color: row.color,
          priority: row.priority,
          is_default: row.is_default,
        });
      }
    }

    // Roster rank lives in the event DB, so it is a second chunked read rather than a join.
    const rankByDiscordId = new Map();
    for (let i = 0; i < userDiscordIds.length; i += CHUNK_SIZE) {
      const chunk = userDiscordIds.slice(i, i + CHUNK_SIZE);
      if (chunk.length === 0) continue;
      const { results: rankRows } = await env.EVENT_TRACK_DB.prepare(
        `SELECT discord_id, rank FROM clan_members WHERE is_active = 1 AND discord_id IN (${chunk.map(() => '?').join(', ')})`,
      )
        .bind(...chunk)
        .all();
      for (const row of rankRows || []) rankByDiscordId.set(String(row.discord_id), row.rank);
    }

    const roster = await loadRoster(env);
    const usersWithRoles = usersList.map((entry) => {
      const roles = rolesByDiscordId.get(String(entry.discord_id)) || [];
      const rank = rankByDiscordId.get(String(entry.discord_id)) ?? null;
      return {
        ...entry,
        roles,
        rank,
        on_roster: isOnRoster(entry, roster),
        rank_mismatch: computeRankMismatch(
          rank,
          roles.map((r) => r.id),
        ),
      };
    });

    // Dashboards read `total` to render user-count stats, so include it here.
    const totalRow = await env.AUTH_DB.prepare('SELECT COUNT(*) as total FROM users').first();

    return json({
      users: usersWithRoles,
      total: totalRow?.total || 0,
      limit,
      offset,
    });
  }

  // GET /auth/admin/roles - List all roles
  if (method === 'GET' && url.pathname === '/auth/admin/roles') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    if (!isSuperAdmin(user.discord_id, env)) {
      const permissions = await getUserPermissions(user.discord_id, env);
      if (!permissions.includes('manage_users')) {
        return error('Forbidden', 403);
      }
    }

    const { results: roles } = await env.AUTH_DB.prepare(
      `
      SELECT id, name, description, color, priority, is_default FROM rbac_roles ORDER BY priority DESC
    `,
    ).all();

    // Attach each role's permission set so admin UIs can render/edit grants.
    const rolesWithPerms = await Promise.all(
      (roles || []).map(async (role) => {
        const perms = await env.AUTH_DB.prepare(
          `
        SELECT p.* FROM rbac_permissions p
        JOIN rbac_role_permissions rp ON p.id = rp.permission_id
        WHERE rp.role_id = ?
      `,
        )
          .bind(role.id)
          .all();
        return { ...role, permissions: perms.results || [] };
      }),
    );

    return json({ roles: rolesWithPerms });
  }

  // POST /auth/admin/users/purge-off-roster - Delete site logins of people not on the roster
  if (method === 'POST' && url.pathname === '/auth/admin/users/purge-off-roster') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    if (!isSuperAdmin(user.discord_id, env)) {
      const permissions = await getUserPermissions(user.discord_id, env);
      if (!permissions.includes('manage_users')) {
        return error('Forbidden', 403);
      }
    }

    const body = await request.json().catch(() => null);
    const ids = [...new Set((Array.isArray(body?.discordIds) ? body.discordIds : []).map(String))];
    if (ids.length === 0 || !ids.every((id) => /^\d{17,20}$/.test(id))) {
      return error('discordIds must be a non-empty list of Discord ids', 400);
    }
    if (ids.length > 200) return error('Too many ids in one request (max 200)', 400);

    const dryRun = body.dryRun === true;
    const result = await purgeOffRoster(env, ids, dryRun);
    if (!dryRun && result.purged.length > 0) {
      const targets = result.purged.map((p) => p.discordId);
      await logActivity(
        user.discord_id,
        user.username,
        'purge_off_roster_logins',
        { target: targets.length === 1 ? targets[0] : null, targets, count: targets.length },
        request,
        env,
      );
    }
    return json({ ...result, dryRun });
  }

  // POST /auth/admin/users/import-discord-bulk - Bulk import Discord user export
  if (method === 'POST' && url.pathname === '/auth/admin/users/import-discord-bulk') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    if (!isSuperAdmin(user.discord_id, env)) {
      const permissions = await getUserPermissions(user.discord_id, env);
      if (!permissions.includes('manage_users')) {
        return error('Forbidden', 403);
      }
    }

    const body = await request.json();
    const users = Array.isArray(body?.users) ? body.users : [];
    const options = body?.options || {};
    const autoUnbanOnSlagRemoval = !!options.autoUnbanOnSlagRemoval;
    // Roles (matched case-insensitively) that mark a user as NOT a full clan member, so the
    // base `member` access role is withheld. `slag` additionally auto-bans (handled below).
    const NON_MEMBER_ROLE_NAMES = new Set(['slag', 'guest', 'applicant', 'prospect']);
    // Pre-membership roles that should be PURGED from the database on import rather than kept.
    // Per admin policy, importing a user tagged `guest` or `applicant` deletes them entirely
    // (users, rbac_user_roles, and clan_members) instead of upserting a dormant record.
    const REMOVE_ON_IMPORT_ROLE_NAMES = new Set(['guest', 'applicant']);
    // Iron Forged API mirror owns membership + primary org roles (member/prospect/staff/…).
    // Discord import must not grant/revoke those, or the two syncs fight. Opt back in with
    // enforceMemberRole / syncClanMembers only for emergency overrides.
    const { IF_MANAGED_ROLE_IDS } = await import('../../lib/ironforgedMembershipSync.js');
    const enforceMemberRole =
      options.enforceMemberRole === true || options.enforceIronforgedMember === true;
    const syncClanMembers = options.syncClanMembers === true;

    if (users.length === 0) {
      return error('users array is required');
    }
    if (users.length > 5000) {
      return error('Too many users in one import (max 5000)', 400);
    }

    const start = Date.now();
    await initClanTables(env.EVENT_TRACK_DB);

    const { results: roles } = await env.AUTH_DB.prepare(
      `
      SELECT id, name FROM rbac_roles
    `,
    ).all();
    const roleById = new Map((roles || []).map((r) => [String(r.id).toLowerCase(), String(r.id)]));
    const roleByName = new Map(
      (roles || []).map((r) => [String(r.name).toLowerCase(), String(r.id)]),
    );
    // The canonical membership role is the built-in `member` role (id 'member'), which is
    // also what the login flow auto-assigns and what site access is gated on.
    const memberRoleId = enforceMemberRole
      ? roleById.get('member') || roleByName.get('member')
      : null;

    // App-only roles (PROTECTED_ROLE_IDS) the import never adds or removes, so a manual grant like Super Admin survives
    // every import. Team workspace roles are Discord-managed and do follow the export.
    // Discord role display names → RBAC role ids (exports name the same role several ways).
    const DISCORD_ROLE_ALIASES = new Map([
      ['events team', 'events_team'],
      ['events team member', 'events_team'],
      ['events-team-member', 'events_team'],
      ['discord team', 'discord_team'],
      ['recruitment team', 'recruitment_team'],
      ['pvm mentor team', 'pvm_mentor_team'],
      ['pvm mentor', 'pvm_mentor_team'], // Discord often uses this singular form
      ['seasonal team', 'seasonal_team'],
      ['admirals', 'admirals'],
      ['admiral', 'admirals'],
    ]);
    // The retired `ironforged_member` role: never granted, and removed wherever the import finds it.
    const ironforgedRoleId =
      roleById.get('ironforged_member') || roleByName.get('iron forged member');

    // Load existing ban states for targeted users in chunks.
    const existingBanMap = new Map();
    const allDiscordIds = users
      .map((u) => String(u?.discord_id || '').trim())
      .filter((id) => /^\d{17,20}$/.test(id));
    // Keep this conservative for D1 variable limits.
    const CHUNK_SIZE = 50;
    for (let i = 0; i < allDiscordIds.length; i += CHUNK_SIZE) {
      const chunk = allDiscordIds.slice(i, i + CHUNK_SIZE);
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => '?').join(', ');
      const { results } = await env.AUTH_DB.prepare(
        `SELECT discord_id, is_banned FROM users WHERE discord_id IN (${placeholders})`,
      )
        .bind(...chunk)
        .all();
      for (const row of results || []) {
        existingBanMap.set(String(row.discord_id), !!row.is_banned);
      }
    }

    let imported = 0;
    let failed = 0;
    let removed = 0;
    let autoBanned = 0;
    let autoUnbanned = 0;
    let memberAssigned = 0;
    let rolesAdded = 0;
    let rolesRemoved = 0;
    let clanUpserts = 0;
    const skippedRoleCounts = {};
    const failures = [];

    // ---- Pass 1: resolve each user's TARGET role set (no DB writes) --------------------
    // We also accumulate the "managed universe": the set of roles the import is authoritative
    // for. A role is only ever removed from a user if it belongs to this universe, so any role
    // that never appears in the export (e.g. a hand-granted app role) is left untouched.
    const targets = [];
    const managedUniverse = new Set();
    // `member` is managed only when opted in; otherwise the Iron Forged membership sync owns it.
    if (enforceMemberRole && memberRoleId) managedUniverse.add(memberRoleId);
    if (ironforgedRoleId) managedUniverse.add(ironforgedRoleId);

    for (const raw of users) {
      const discordId = String(raw?.discord_id || '').trim();
      if (!/^\d{17,20}$/.test(discordId)) {
        failed += 1;
        failures.push({ discord_id: discordId || 'unknown', error: 'Invalid discord_id' });
        continue;
      }

      const rsn = String(raw?.rsn || '').trim() || null;
      const username = String(raw?.username || '').trim() || null;
      const globalName = String(raw?.global_name || raw?.globalName || '').trim() || null;
      const displayName =
        String(raw?.display_name || raw?.displayName || raw?.nick || raw?.rsn || '').trim() || null;
      const rank = String(raw?.rank || '').trim() || 'member';
      const roleInputs = Array.isArray(raw?.roles) ? raw.roles : [];
      const normalizedRoles = Array.from(
        new Set(roleInputs.map((r) => String(r || '').trim()).filter(Boolean)),
      );
      const hasSlagRole = normalizedRoles.some((r) => r.toLowerCase() === 'slag');
      // Non-member statuses never receive the base `member` access role. `slag` is handled
      // separately below (it also triggers an auto-ban); guest/applicant/prospect are simply
      // pre-membership tags that should not grant site access.
      const hasNonMemberRole = normalizedRoles.some((r) =>
        NON_MEMBER_ROLE_NAMES.has(r.toLowerCase()),
      );
      // Guest/applicant are purged rather than upserted (see REMOVE_ON_IMPORT_ROLE_NAMES).
      const hasRemovableRole = normalizedRoles.some((r) =>
        REMOVE_ON_IMPORT_ROLE_NAMES.has(r.toLowerCase()),
      );

      // Map export role names/ids to RBAC role ids. Skip IF-managed access/org roles so Discord
      // import cannot fight the Iron Forged membership sync. Unknown names are tallied as skipped.
      const desiredRoleIds = new Set();
      for (const roleInput of normalizedRoles) {
        const roleLower = roleInput.toLowerCase();
        const aliasedId = DISCORD_ROLE_ALIASES.get(roleLower);
        const roleId =
          (aliasedId && roleById.get(aliasedId)) ||
          roleById.get(roleLower) ||
          roleByName.get(roleLower);
        if (!roleId) {
          skippedRoleCounts[roleInput] = (skippedRoleCounts[roleInput] || 0) + 1;
          continue;
        }
        if (roleId === ironforgedRoleId) continue;
        if (IF_MANAGED_ROLE_IDS.has(roleId) && !enforceMemberRole) continue;
        desiredRoleIds.add(roleId);
        // Roles that arrive via the export are import-managed (unless explicitly protected).
        if (!PROTECTED_ROLE_IDS.has(roleId) && !IF_MANAGED_ROLE_IDS.has(roleId)) {
          managedUniverse.add(roleId);
        } else if (!PROTECTED_ROLE_IDS.has(roleId) && enforceMemberRole) {
          managedUniverse.add(roleId);
        }
      }
      if (enforceMemberRole && !hasNonMemberRole && memberRoleId) desiredRoleIds.add(memberRoleId);

      targets.push({
        discordId,
        rsn,
        username,
        globalName,
        displayName,
        rank,
        hasSlagRole,
        hasRemovableRole,
        desiredRoleIds,
      });
    }

    // ---- Batch-load each targeted user's CURRENT roles (chunked, avoids N+1) ----------
    const currentRolesByUser = new Map();
    const targetIds = targets.map((t) => t.discordId);
    for (let i = 0; i < targetIds.length; i += CHUNK_SIZE) {
      const chunk = targetIds.slice(i, i + CHUNK_SIZE);
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => '?').join(', ');
      const { results } = await env.AUTH_DB.prepare(
        `SELECT discord_id, role_id FROM rbac_user_roles WHERE discord_id IN (${placeholders})`,
      )
        .bind(...chunk)
        .all();
      for (const row of results || []) {
        const id = String(row.discord_id);
        if (!currentRolesByUser.has(id)) currentRolesByUser.set(id, new Set());
        currentRolesByUser.get(id).add(String(row.role_id));
      }
    }

    // Grant ceiling (see canActOnUser): only roles within the caller's own permissions are
    // added or removed, and env super-admins are never purged, banned or re-roled from here.
    const actorIsSuper = isSuperAdmin(user.discord_id, env);
    const actorPerms = new Set(actorIsSuper ? [] : await getUserPermissions(user.discord_id, env));
    const grantable = new Map();
    const canGrant = async (roleId) => {
      if (actorIsSuper) return true;
      if (!grantable.has(roleId)) {
        grantable.set(
          roleId,
          (await getRolePermissions(env, roleId)).every((p) => actorPerms.has(p)),
        );
      }
      return grantable.get(roleId);
    };

    // ---- Pass 2: upsert user/clan/ban state, then reconcile managed roles --------------
    for (const target of targets) {
      const {
        discordId,
        rsn,
        username,
        globalName,
        displayName,
        rank,
        hasSlagRole,
        hasRemovableRole,
        desiredRoleIds,
      } = target;
      if (!actorIsSuper && isSuperAdmin(discordId, env)) continue;
      try {
        // Guest/applicant users are purged from every store instead of being imported. Safety:
        // never delete an account that holds a protected/elevated role (e.g. a manual Super
        // Admin grant) — fall through to normal handling in that unlikely case.
        if (hasRemovableRole) {
          const currentRoles = currentRolesByUser.get(discordId) || new Set();
          const hasProtectedRole = [...currentRoles].some((roleId) =>
            PROTECTED_ROLE_IDS.has(roleId),
          );
          if (!hasProtectedRole) {
            await purgeUserAccount(env, discordId);
            removed += 1;
            continue;
          }
        }

        await env.AUTH_DB.prepare(
          `
          INSERT OR IGNORE INTO users (discord_id, username, global_name, created_at, updated_at)
          VALUES (?, ?, ?, datetime('now'), datetime('now'))
        `,
        )
          .bind(discordId, username, globalName)
          .run();

        await env.AUTH_DB.prepare(
          `
          UPDATE users
          SET
            username = COALESCE(?, username),
            global_name = COALESCE(?, global_name),
            rsn = COALESCE(?, rsn),
            updated_at = datetime('now')
          WHERE discord_id = ?
        `,
        )
          .bind(username, globalName, rsn, discordId)
          .run();

        // clan_members RSN/rank is owned by the Iron Forged membership sync unless opted in.
        if (syncClanMembers && rsn) {
          await env.EVENT_TRACK_DB.prepare(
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
            .bind(discordId, rsn, displayName || rsn, rank || null)
            .run();
          clanUpserts += 1;
        }

        if (hasSlagRole) {
          await env.AUTH_DB.prepare(
            `
            UPDATE users
            SET is_banned = 1, ban_reason = ?, updated_at = datetime('now')
            WHERE discord_id = ?
          `,
          )
            .bind('Auto-banned from Discord role import (slag)', discordId)
            .run();
          autoBanned += 1;
        } else if (autoUnbanOnSlagRemoval && existingBanMap.get(discordId)) {
          await env.AUTH_DB.prepare(
            `
            UPDATE users
            SET is_banned = 0, ban_reason = NULL, updated_at = datetime('now')
            WHERE discord_id = ?
          `,
          )
            .bind(discordId)
            .run();
          autoUnbanned += 1;
        }

        // Reconcile: add any missing target roles, then remove managed roles the user should
        // no longer have (demotions, the retired ironforged_member role, member for non-members). Roles
        // outside the managed universe — including protected app roles — are never removed.
        const currentRoles = currentRolesByUser.get(discordId) || new Set();

        for (const roleId of desiredRoleIds) {
          if (currentRoles.has(roleId)) continue;
          if (!(await canGrant(roleId))) continue;
          await env.AUTH_DB.prepare(
            `
            INSERT OR IGNORE INTO rbac_user_roles (discord_id, role_id, granted_by, granted_at)
            VALUES (?, ?, ?, datetime('now'))
          `,
          )
            .bind(discordId, roleId, user.discord_id)
            .run();
          rolesAdded += 1;
        }

        for (const roleId of currentRoles) {
          if (PROTECTED_ROLE_IDS.has(roleId)) continue;
          if (!managedUniverse.has(roleId)) continue;
          if (desiredRoleIds.has(roleId)) continue;
          if (!(await canGrant(roleId))) continue;
          await env.AUTH_DB.prepare(
            'DELETE FROM rbac_user_roles WHERE discord_id = ? AND role_id = ?',
          )
            .bind(discordId, roleId)
            .run();
          rolesRemoved += 1;
        }

        if (memberRoleId && desiredRoleIds.has(memberRoleId)) memberAssigned += 1;

        imported += 1;
      } catch (e) {
        failed += 1;
        failures.push({
          discord_id: discordId,
          error: e?.message || 'Unknown import error',
        });
      }
    }

    const importSummary = {
      imported,
      failed,
      removed,
      autoBanned,
      autoUnbanned,
      memberAssigned,
      rolesAdded,
      rolesRemoved,
      ironforgedAssigned: memberAssigned,
      clanUpserts,
      skippedRoles: skippedRoleCounts,
      failurePreview: failures.slice(0, 25),
      durationMs: Date.now() - start,
      usedBulkEndpoint: true,
    };
    await logActivity(
      user.discord_id,
      user.username,
      'import_discord_bulk',
      {
        imported,
        failed,
        removed,
        autoBanned,
        autoUnbanned,
        rolesAdded,
        rolesRemoved,
        clanUpserts,
        durationMs: importSummary.durationMs,
      },
      request,
      env,
    );
    return json({ success: true, ...importSummary });
  }

  // GET /auth/admin/ironforged/sync-status — mirror job freshness for Discord team UI
  if (method === 'GET' && url.pathname === '/auth/admin/ironforged/sync-status') {
    const adminUser = await getAuthUser(request, env);
    if (!adminUser) return error('Not authenticated', 401);
    const adminPerms = await getUserPermissions(adminUser.discord_id, env);
    const adminIsSuper = isSuperAdmin(adminUser.discord_id, env);
    if (
      !adminIsSuper &&
      !adminPerms.includes('manage_users') &&
      !adminPerms.includes('view_admin')
    ) {
      return error('Forbidden', 403);
    }
    if (!env.EVENT_TRACK_DB) return error('EVENT_TRACK_DB unavailable', 503);
    const { getIronforgedSyncStatus } = await import('../../lib/ironforgedMirror.js');
    const { resolveIronforgedConfig } = await import('../../lib/ironforgedApi.js');
    const status = await getIronforgedSyncStatus(env.EVENT_TRACK_DB);
    const cfg = resolveIronforgedConfig(env);
    const cronsEnabled = env.ENVIRONMENT === 'production';
    // Staging runs no crons, so show prod's mirror health beside the empty job table.
    const prodMirror = cronsEnabled
      ? undefined
      : await (await import('../../lib/prodMirror.js')).getProdMirrorStatus();
    // Per job: when prod last copied it into staging, the last copy error, or that staging runs it.
    let copy;
    if (!cronsEnabled) {
      const stagingCopy = await import('../../lib/stagingCopy.js');
      const state = await stagingCopy.readCopyState(env.EVENT_TRACK_DB).catch(() => ({}));
      const own = stagingCopy.stagingJobs(env);
      copy = Object.fromEntries(
        stagingCopy.CRON_JOBS.map((job) => [
          job,
          {
            copiedAt: state[job]?.copiedAt ?? null,
            copyError: state[job]?.copyError ?? null,
            runByStaging: own.includes(job),
          },
        ]),
      );
    }
    return json({
      success: true,
      cronsEnabled,
      ...(cronsEnabled ? {} : { prodMirror, copy }),
      configured: Boolean(cfg.apiKey),
      label: cfg.label,
      baseUrl: cfg.baseUrl,
      ...status,
    });
  }

  // POST /auth/admin/ironforged/sync — force a full IF API mirror pass + membership apply
  if (method === 'POST' && url.pathname === '/auth/admin/ironforged/sync') {
    const adminUser = await getAuthUser(request, env);
    if (!adminUser) return error('Not authenticated', 401);
    const adminPerms = await getUserPermissions(adminUser.discord_id, env);
    const adminIsSuper = isSuperAdmin(adminUser.discord_id, env);
    if (!adminIsSuper && !adminPerms.includes('manage_users')) {
      return error('Forbidden', 403);
    }
    const { runIronforgedMirrorCron } = await import('../../lib/ironforgedMirror.js');
    const result = await runIronforgedMirrorCron(env, { force: true });
    await logActivity(
      adminUser.discord_id,
      adminUser.username,
      'if_mirror_sync',
      {
        skipped: result?.skipped || false,
        reason: result?.reason || null,
        membersUpserted: result?.members?.upserted,
        membershipUpserts: result?.membership?.upsertedUsers,
        ms: result?.ms,
      },
      request,
      env,
    );
    return json({ success: !result?.skipped || result?.reason === 'fresh', ...result });
  }

  // POST /auth/admin/ironforged/sync-user — refresh one member from IF API
  if (method === 'POST' && url.pathname === '/auth/admin/ironforged/sync-user') {
    const adminUser = await getAuthUser(request, env);
    if (!adminUser) return error('Not authenticated', 401);
    const adminPerms = await getUserPermissions(adminUser.discord_id, env);
    const adminIsSuper = isSuperAdmin(adminUser.discord_id, env);
    if (!adminIsSuper && !adminPerms.includes('manage_users')) {
      return error('Forbidden', 403);
    }
    if (!env.EVENT_TRACK_DB) return error('EVENT_TRACK_DB unavailable', 503);

    const body = await request.json().catch(() => ({}));
    const discordId =
      body?.discord_id != null && String(body.discord_id).trim()
        ? String(body.discord_id).trim()
        : null;
    const rsn = body?.rsn != null && String(body.rsn).trim() ? String(body.rsn).trim() : null;
    if (!discordId && !rsn) return error('discord_id or rsn is required', 400);

    const { syncIronforgedUserBundle } = await import('../../lib/ironforgedMirror.js');
    const result = await syncIronforgedUserBundle(env, env.EVENT_TRACK_DB, {
      discordId,
      rsn,
      force: true,
    });
    await logActivity(
      adminUser.discord_id,
      adminUser.username,
      'if_user_sync',
      {
        discordId,
        rsn,
        ok: result?.ok,
        nickname: result?.member?.member?.nickname || result?.membership?.nickname || null,
      },
      request,
      env,
    );
    if (!result.ok) {
      return error(
        result.member?.error || result.points?.error || result.ingots?.error || 'Sync failed',
        result.status || 502,
      );
    }
    return json({ success: true, ...result });
  }

  // POST /auth/admin/ironforged/sync-membership — force IF mirror → users/RBAC/clan_members
  if (method === 'POST' && url.pathname === '/auth/admin/ironforged/sync-membership') {
    const adminUser = await getAuthUser(request, env);
    if (!adminUser) return error('Not authenticated', 401);
    const adminPerms = await getUserPermissions(adminUser.discord_id, env);
    const adminIsSuper = isSuperAdmin(adminUser.discord_id, env);
    if (!adminIsSuper && !adminPerms.includes('manage_users')) {
      return error('Forbidden', 403);
    }
    const { applyIronforgedMembershipSync } = await import('../../lib/ironforgedMembershipSync.js');
    const result = await applyIronforgedMembershipSync(env, { deactivateMissing: true });
    await logActivity(
      adminUser.discord_id,
      adminUser.username,
      'if_membership_sync',
      {
        upsertedUsers: result?.upsertedUsers,
        clanUpserts: result?.clanUpserts,
        rolesAdded: result?.rolesAdded,
        rolesRemoved: result?.rolesRemoved,
        deactivated: result?.deactivated,
      },
      request,
      env,
    );
    return json({ success: true, ...result });
  }

  // =========================================================================
  // ADMIN MANAGEMENT ENDPOINTS
  // -------------------------------------------------------------------------
  // The routes above return before this guarded block; anything else under /auth/admin
  // needs view_admin, manage_users or manage_roles first.
  // =========================================================================
  if (url.pathname.startsWith('/auth/admin')) {
    const adminUser = await getAuthUser(request, env);
    if (!adminUser) return error('Not authenticated', 401);

    const adminPerms = await getUserPermissions(adminUser.discord_id, env);
    const adminIsSuper = isSuperAdmin(adminUser.discord_id, env);
    const hasAdminAccess =
      adminIsSuper ||
      adminPerms.includes('view_admin') ||
      adminPerms.includes('manage_users') ||
      adminPerms.includes('manage_roles');

    if (!hasAdminAccess) return error('Forbidden', 403);

    const canManageUsers = adminIsSuper || adminPerms.includes('manage_users');

    // GET /auth/admin/users/:discordId/audit - Newest 20 audit entries by or about the user
    const auditMatch = url.pathname.match(/^\/auth\/admin\/users\/(\d{17,20})\/audit$/);
    if (method === 'GET' && auditMatch) {
      if (!canManageUsers) return error('Forbidden', 403);
      // shortcut: json_extract scans activity_logs for `target`; add an index column if it grows large.
      const { results } = await env.AUTH_DB.prepare(
        `SELECT timestamp, action, discord_username, details FROM activity_logs
         WHERE discord_id = ?1 OR json_extract(CASE WHEN json_valid(details) THEN details END, '$.target') = ?1
         ORDER BY timestamp DESC, id DESC LIMIT 20`,
      )
        .bind(auditMatch[1])
        .all();
      return json({
        success: true,
        entries: (results || []).map((row) => ({
          at: row.timestamp,
          action: row.action,
          actor: row.discord_username,
          details: row.details ? JSON.parse(row.details) : null,
        })),
      });
    }

    // POST /auth/admin/users - Add user by Discord ID
    if (method === 'POST' && url.pathname === '/auth/admin/users') {
      if (!canManageUsers) return error('Forbidden', 403);

      const body = await request.json();
      const { discord_id } = body;
      if (!discord_id) return error('discord_id required');

      await env.AUTH_DB.prepare(
        `
        INSERT OR IGNORE INTO users (discord_id, created_at)
        VALUES (?, datetime('now'))
      `,
      )
        .bind(discord_id)
        .run();

      await logActivity(
        adminUser.discord_id,
        adminUser.username,
        'add_user',
        { target: discord_id },
        request,
        env,
      );
      return json({ success: true });
    }

    // PATCH /auth/admin/users/:discordId - Update user props (rsn, ban status)
    if (method === 'PATCH' && url.pathname.match(/^\/auth\/admin\/users\/\d{17,20}$/)) {
      if (!canManageUsers) return error('Forbidden', 403);

      const discordId = url.pathname.split('/').pop();
      if (!(await canActOnUser(env, adminUser.discord_id, discordId)))
        return error('Forbidden', 403);
      const body = await request.json();
      const { rsn, is_banned, ban_reason } = body;

      const updates = [];
      const params = [];
      if (rsn !== undefined) {
        updates.push('rsn = ?');
        params.push(rsn || null);
      }
      if (is_banned !== undefined) {
        updates.push('is_banned = ?');
        params.push(is_banned ? 1 : 0);
      }
      if (ban_reason !== undefined) {
        updates.push('ban_reason = ?');
        params.push(ban_reason || null);
      }
      if (updates.length === 0) return error('No fields to update');

      updates.push("updated_at = datetime('now')");
      params.push(discordId);

      await env.AUTH_DB.prepare(`UPDATE users SET ${updates.join(', ')} WHERE discord_id = ?`)
        .bind(...params)
        .run();
      await logActivity(
        adminUser.discord_id,
        adminUser.username,
        'update_user',
        { target: discordId, fields: Object.keys(body) },
        request,
        env,
      );
      return json({ success: true });
    }

    // POST /auth/admin/users/:discordId/ban - Toggle ban status
    if (method === 'POST' && url.pathname.match(/^\/auth\/admin\/users\/\d{17,20}\/ban$/)) {
      if (!canManageUsers) return error('Forbidden', 403);

      const discordId = url.pathname.split('/')[4];
      if (!(await canActOnUser(env, adminUser.discord_id, discordId)))
        return error('Forbidden', 403);
      const body = await request.json();
      const { is_banned, ban_reason } = body;

      await env.AUTH_DB.prepare(
        `
        UPDATE users SET is_banned = ?, ban_reason = ?, updated_at = datetime('now') WHERE discord_id = ?
      `,
      )
        .bind(is_banned ? 1 : 0, ban_reason || null, discordId)
        .run();

      await logActivity(
        adminUser.discord_id,
        adminUser.username,
        is_banned ? 'ban_user' : 'unban_user',
        { target: discordId, ban_reason },
        request,
        env,
      );
      return json({ success: true });
    }

    // POST / DELETE /auth/admin/user-roles - Give or take one team or app role
    if ((method === 'POST' || method === 'DELETE') && url.pathname === '/auth/admin/user-roles') {
      if (!canManageUsers) return error('Forbidden', 403);
      const { discord_id, role_id } = await request.json().catch(() => ({}));
      if (!discord_id || !role_id) return error('discord_id and role_id required');
      // The roster sync would undo a rank change within minutes, so ranks are only set in Iron Forged.
      if (IF_MANAGED_ROLE_IDS.has(role_id)) {
        return error('Ranks come from Iron Forged. Change the rank there.');
      }
      if (role_id === 'super_admin') return error('Super admin is set in SUPER_ADMIN_IDS only.');
      if (!(await canActOnUser(env, adminUser.discord_id, discord_id, role_id))) {
        return error('Forbidden', 403);
      }
      const assign = method === 'POST';
      const write = assign
        ? env.AUTH_DB.prepare(
            'INSERT OR IGNORE INTO rbac_user_roles (discord_id, role_id, granted_by) VALUES (?, ?, ?)',
          ).bind(discord_id, role_id, adminUser.discord_id)
        : env.AUTH_DB.prepare(
            'DELETE FROM rbac_user_roles WHERE discord_id = ? AND role_id = ?',
          ).bind(discord_id, role_id);
      await write.run();
      await logActivity(
        adminUser.discord_id,
        adminUser.username,
        assign ? 'assign_role' : 'remove_role',
        { target: discord_id, role_id },
        request,
        env,
      );
      return json({ success: true });
    }

    // GET /auth/admin/user-roles/:discordId - Get a user's roles
    if (method === 'GET' && url.pathname.match(/^\/auth\/admin\/user-roles\/\d{17,20}$/)) {
      const discordId = url.pathname.split('/').pop();
      const roles = await getUserRoles(discordId, env);
      return json({ roles });
    }
  }

  return null;
}
