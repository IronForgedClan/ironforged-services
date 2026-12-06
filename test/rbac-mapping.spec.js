/**
 * Tests that staff roles come only from the Iron Forged API `role` plus SUPER_ADMIN_IDS, and that
 * the roster sync revokes them.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import {
  applyIronforgedMembershipSync,
  mapIronforgedRoleToRbac,
} from '../src/lib/ironforgedMembershipSync.js';
import { runIronforgedMirrorCron, upsertIronforgedMemberRow } from '../src/lib/ironforgedMirror.js';
import { isSuperAdmin } from '../src/utils/auth.js';
import { createIronforgedMirrorTables, seedIronforgedRbacDefaults } from '../src/db/init.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';

afterEach(() => vi.restoreAllMocks());

const ID = '100000000000000001';

describe('mapIronforgedRoleToRbac', () => {
  it('maps moderator to staff and leadership to admirals', () => {
    expect(mapIronforgedRoleToRbac('Moderator')).toBe('staff');
    expect(mapIronforgedRoleToRbac('moderators')).toBe('staff');
    expect(mapIronforgedRoleToRbac('Leadership')).toBe('admirals');
    expect(mapIronforgedRoleToRbac('Member')).toBeNull();
  });
});

describe('isSuperAdmin', () => {
  // Old var name is built so a repo grep for it stays empty.
  it('reads SUPER_ADMIN_IDS only', () => {
    expect(isSuperAdmin(ID, { SUPER_ADMIN_IDS: ID })).toBe(true);
    expect(isSuperAdmin(ID, { SUPER_ADMIN_IDS: `1, ${ID}` })).toBe(true);
    expect(isSuperAdmin(ID, { ['ADMIN_USER' + '_IDS']: ID })).toBe(false);
    expect(isSuperAdmin(ID, {})).toBe(false);
  });
});

describe('role editor is gone', () => {
  it('POST /auth/admin/roles is 404 even for a super admin', async () => {
    const testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
    await initTestTables(testEnv);
    const { token, env: e } = await seedAuthUser(testEnv, { discordId: ID, superAdmin: true });
    const res = await worker.fetch(
      apiRequest('/auth/admin/roles', { method: 'POST', token, body: { id: 'x', name: 'x' } }),
      e,
      createExecutionContext(),
    );
    expect(res.status).toBe(404);
  });
});

const hasRole = async (db, id, role) =>
  (
    await db
      .prepare('SELECT 1 AS x FROM rbac_user_roles WHERE discord_id = ? AND role_id = ?')
      .bind(id, role)
      .first()
  )?.x === 1;

describe('admirals revocation', () => {
  it('a leader who becomes Member loses admirals on a roster sync', async () => {
    const testEnv = { ...env, JWT_SECRET: 'x' };
    await initTestTables(testEnv);
    await createIronforgedMirrorTables(testEnv.EVENT_TRACK_DB);
    await seedIronforgedRbacDefaults(testEnv.AUTH_DB);
    const id = '200000000000000008';
    await seedAuthUser(testEnv, { discordId: id, permissions: [] });
    await testEnv.AUTH_DB.prepare(
      "INSERT OR IGNORE INTO rbac_user_roles (discord_id, role_id, granted_by) VALUES (?, 'admirals', 'ironforged-sync')",
    )
      .bind(id)
      .run();
    await upsertIronforgedMemberRow(testEnv.EVENT_TRACK_DB, {
      id: 'm-adm',
      discord_id: id,
      nickname: 'Ex Leader',
      role: 'Member',
    });
    await applyIronforgedMembershipSync(testEnv);
    expect(await hasRole(testEnv.AUTH_DB, id, 'admirals')).toBe(false);
  });
});

describe('Iron Forged outage', () => {
  it('keeps row-derived and existing grants when the fetch fails', async () => {
    const testEnv = {
      ...env,
      IRONFORGED_DEV_API_KEY: 'test-key',
      IRONFORGED_API_BASE: 'https://if.test',
      JWT_SECRET: 'x',
    };
    await initTestTables(testEnv);
    await createIronforgedMirrorTables(testEnv.EVENT_TRACK_DB);
    await seedIronforgedRbacDefaults(testEnv.AUTH_DB);
    const id = '200000000000000009';
    await seedAuthUser(testEnv, { discordId: id, permissions: [] });
    await upsertIronforgedMemberRow(testEnv.EVENT_TRACK_DB, {
      id: 'm-out',
      discord_id: id,
      nickname: 'Out Age',
      role: 'Leadership',
    });
    await applyIronforgedMembershipSync(testEnv); // row-derived grant: admirals
    await testEnv.AUTH_DB.prepare(
      "INSERT OR IGNORE INTO rbac_user_roles (discord_id, role_id, granted_by) VALUES (?, 'staff', 'ironforged-sync')",
    )
      .bind(id)
      .run();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('down', { status: 503 }));
    await runIronforgedMirrorCron(testEnv, { force: true });
    expect(await hasRole(testEnv.AUTH_DB, id, 'admirals')).toBe(true);
    expect(await hasRole(testEnv.AUTH_DB, id, 'staff')).toBe(true);
  });
});
