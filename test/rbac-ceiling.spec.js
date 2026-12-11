/**
 * Worker tests for staff user admin limits: role grants only for roles the Iron Forged sync doesn't
 * own and within the caller's permissions, env super-admins can't be banned or edited, and a ban
 * ends the user's session.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';

const ACTOR = '100000000000000001';
const PEER = '100000000000000002';
const BOSS = '100000000000000003';

async function setup() {
  const testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
  await initTestTables(testEnv);
  const { token } = await seedAuthUser(testEnv, {
    discordId: ACTOR,
    permissions: ['manage_users', 'view_admin'],
  });
  await seedAuthUser(testEnv, { discordId: PEER, permissions: ['view_admin'] });
  // BOSS is an env super-admin; the actor is not.
  const { env: withBoss } = await seedAuthUser(testEnv, { discordId: BOSS, superAdmin: true });
  // A role above the actor: carries manage_roles, which the actor lacks.
  const db = testEnv.AUTH_DB;
  await db
    .prepare(
      "INSERT OR IGNORE INTO rbac_permissions (id, name, category) VALUES ('manage_roles', 'manage_roles', 'admin')",
    )
    .run();
  await db
    .prepare(
      "INSERT OR IGNORE INTO rbac_roles (id, name, description, priority) VALUES ('test_big', 'test_big', 'above actor', 90)",
    )
    .run();
  await db
    .prepare(
      "INSERT OR IGNORE INTO rbac_role_permissions (role_id, permission_id) VALUES ('test_big', 'manage_roles')",
    )
    .run();
  await db
    .prepare(
      "INSERT OR IGNORE INTO rbac_roles (id, name, description, priority) VALUES ('events_team', 'Events Team', 'team', 40), ('staff', 'Staff', 'rank', 60), ('super_admin', 'Super Admin', 'app', 100)",
    )
    .run();
  return { testEnv: withBoss, token };
}

const call = (testEnv, path, opts) =>
  worker.fetch(apiRequest(path, opts), testEnv, createExecutionContext());

describe('grant ceiling', () => {
  const grant = (testEnv, token, roleId, method = 'POST') =>
    call(testEnv, '/auth/admin/user-roles', {
      method,
      token,
      body: { discord_id: PEER, role_id: roleId },
    });
  const holds = async (testEnv, roleId) =>
    Boolean(
      await testEnv.AUTH_DB.prepare(
        'SELECT 1 FROM rbac_user_roles WHERE discord_id = ? AND role_id = ?',
      )
        .bind(PEER, roleId)
        .first(),
    );

  it('assigns and removes a team role', async () => {
    const { testEnv, token } = await setup();
    expect((await grant(testEnv, token, 'events_team')).status).toBe(200);
    expect(await holds(testEnv, 'events_team')).toBe(true);
    expect((await grant(testEnv, token, 'events_team', 'DELETE')).status).toBe(200);
    expect(await holds(testEnv, 'events_team')).toBe(false);
  });

  it('refuses ranks, which come from the Iron Forged roster', async () => {
    const { testEnv, token } = await setup();
    const res = await grant(testEnv, token, 'staff');
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Iron Forged/);
    expect(await holds(testEnv, 'staff')).toBe(false);
  });

  it('refuses super_admin, which only the SUPER_ADMIN_IDS secret grants', async () => {
    const { testEnv, token } = await setup();
    expect((await grant(testEnv, token, 'super_admin')).status).toBe(400);
  });

  it('blocks granting a role with permissions the actor lacks', async () => {
    const { testEnv, token } = await setup();
    expect((await grant(testEnv, token, 'test_big')).status).toBe(403);
  });

  it('blocks banning or editing an env super-admin', async () => {
    const { testEnv, token } = await setup();
    const ban = await call(testEnv, `/auth/admin/users/${BOSS}/ban`, {
      method: 'POST',
      token,
      body: { is_banned: true },
    });
    expect(ban.status).toBe(403);
    const patch = await call(testEnv, `/auth/admin/users/${BOSS}`, {
      method: 'PATCH',
      token,
      body: { is_banned: true },
    });
    expect(patch.status).toBe(403);
  });
});

describe('ban', () => {
  it('ends an existing session immediately', async () => {
    const { testEnv, token } = await setup();
    expect((await call(testEnv, '/auth/admin/users', { token })).status).toBe(200);
    await testEnv.AUTH_DB.prepare('UPDATE users SET is_banned = 1 WHERE discord_id = ?')
      .bind(ACTOR)
      .run();
    expect((await call(testEnv, '/auth/admin/users', { token })).status).toBe(401);
  });
});
