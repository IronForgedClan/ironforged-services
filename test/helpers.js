/**
 * Shared setup for the Worker test suites: creates the tables, seeds users and builds requests.
 */
import { createJWT } from '../src/utils/jwt.js';
import { initAuthTables, initClanTables } from '../src/db/init.js';

/**
 * @param {object} testEnv
 * @returns {Promise<void>}
 */
export async function initTestTables(testEnv) {
  await initAuthTables(testEnv.AUTH_DB);
  await initClanTables(testEnv.EVENT_TRACK_DB);
}

/**
 * Seeds a user + session and optionally RBAC roles / permissions.
 *
 * @param {object} testEnv
 * @param {object} opts
 * @param {string} opts.discordId
 * @param {string[]} [opts.roleNames] - RBAC role ids/names (e.g. 'admiral', 'staff')
 * @param {string[]} [opts.permissions] - permission names attached via synthetic roles
 * @param {boolean} [opts.superAdmin] - add discordId to SUPER_ADMIN_IDS on returned env
 * @returns {Promise<{ token: string, env: object }>}
 */
export async function seedAuthUser(
  testEnv,
  { discordId, roleNames = [], permissions = [], superAdmin = false },
) {
  await testEnv.AUTH_DB.prepare(
    "INSERT OR REPLACE INTO users (discord_id, username, created_at, updated_at) VALUES (?, ?, datetime('now'), datetime('now'))",
  )
    .bind(discordId, `user-${discordId}`)
    .run();

  const sessionId = `sess-${discordId.slice(-8)}`;
  await testEnv.AUTH_DB.prepare(
    "INSERT OR REPLACE INTO sessions (id, discord_id, token_hash, expires_at) VALUES (?, ?, 'hash', '2099-01-01T00:00:00.000Z')",
  )
    .bind(sessionId, discordId)
    .run();

  await testEnv.AUTH_DB.prepare('DELETE FROM rbac_user_roles WHERE discord_id = ?')
    .bind(discordId)
    .run();

  for (const roleName of roleNames) {
    const roleId = String(roleName).trim().toLowerCase();
    await testEnv.AUTH_DB.prepare(
      "INSERT OR IGNORE INTO rbac_roles (id, name, description, priority) VALUES (?, ?, 'test rank', 50)",
    )
      .bind(roleId, roleName)
      .run();
    // INSERT OR IGNORE keeps a seeded role's name; rank checks also match on name, so use the test's.
    await testEnv.AUTH_DB.prepare('UPDATE rbac_roles SET name = ? WHERE id = ?')
      .bind(roleName, roleId)
      .run();
    await testEnv.AUTH_DB.prepare(
      "INSERT OR IGNORE INTO rbac_user_roles (discord_id, role_id, granted_by) VALUES (?, ?, 'tests')",
    )
      .bind(discordId, roleId)
      .run();
  }

  for (const permissionName of permissions) {
    const roleId = `perm_role_${permissionName}`;
    await testEnv.AUTH_DB.prepare(
      "INSERT OR IGNORE INTO rbac_permissions (id, name, category) VALUES (?, ?, 'admin')",
    )
      .bind(permissionName, permissionName)
      .run();
    await testEnv.AUTH_DB.prepare(
      "INSERT OR IGNORE INTO rbac_roles (id, name, description, priority) VALUES (?, ?, 'perm carrier', 1)",
    )
      .bind(roleId, roleId)
      .run();
    await testEnv.AUTH_DB.prepare(
      'INSERT OR IGNORE INTO rbac_role_permissions (role_id, permission_id) VALUES (?, ?)',
    )
      .bind(roleId, permissionName)
      .run();
    await testEnv.AUTH_DB.prepare(
      "INSERT OR IGNORE INTO rbac_user_roles (discord_id, role_id, granted_by) VALUES (?, ?, 'tests')",
    )
      .bind(discordId, roleId)
      .run();
  }

  const token = await createJWT(
    { sub: discordId, sid: sessionId, exp: Date.now() + 5 * 60_000 },
    testEnv.JWT_SECRET,
  );

  let nextEnv = testEnv;
  if (superAdmin) {
    const existing = String(testEnv.SUPER_ADMIN_IDS || '');
    const ids = new Set(
      existing
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    );
    ids.add(discordId);
    nextEnv = { ...testEnv, SUPER_ADMIN_IDS: [...ids].join(',') };
  }

  return { token, env: nextEnv };
}

/**
 * @param {string} path
 * @param {object} opts
 * @param {string} [opts.method]
 * @param {string} [opts.token]
 * @param {object} [opts.body]
 * @returns {Request}
 */
export function apiRequest(path, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (token) headers.Cookie = `auth_token=${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return new Request(`https://api.example.com${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}
