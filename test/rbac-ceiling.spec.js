/**
 * Worker tests for staff user admin limits: no flat role-grant route, env super-admins can't be
 * banned or edited, and a ban ends the user's session.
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
  return { testEnv: withBoss, token };
}

const call = (testEnv, path, opts) =>
  worker.fetch(apiRequest(path, opts), testEnv, createExecutionContext());

describe('grant ceiling', () => {
  it('has no flat role-grant route any more', async () => {
    const { testEnv, token } = await setup();
    const res = await call(testEnv, '/auth/admin/user-roles', {
      method: 'POST',
      token,
      body: { discord_id: PEER, role_id: 'perm_role_view_admin' },
    });
    expect(res.status).toBe(404);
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
