/**
 * Worker tests for seasonal visibility: who may change the scope, and who may read seasonal data
 * by scope, event end and seasonal team membership.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { createJWT } from '../src/utils/jwt.js';
import { initAuthTables, initClanTables } from '../src/db/init.js';
import { apiRequest, seedAuthUser } from './helpers.js';
import {
  getActiveSeasonalEvent,
  requireSeasonalReadAccess,
} from '../src/routes/clan/seasonalEvent.js';

/**
 * The status a seasonal read route answers with: 200 when requireSeasonalReadAccess allows the
 * request, otherwise the status it returns.
 *
 * @param {object} testEnv
 * @param {string} [token]
 * @returns {Promise<number>}
 */
async function seasonalReadStatus(testEnv, token) {
  const event = await getActiveSeasonalEvent(testEnv.EVENT_TRACK_DB);
  const access = await requireSeasonalReadAccess(
    apiRequest('/clan/seasonal-event/delve/board', { token }),
    testEnv,
    event,
  );
  return access.allowed ? 200 : access.status;
}

/**
 * Seeds tables needed for seasonal visibility tests.
 *
 * @param {object} testEnv
 * @returns {Promise<void>}
 */
async function initTestTables(testEnv) {
  await initAuthTables(testEnv.AUTH_DB);
  await initClanTables(testEnv.EVENT_TRACK_DB);
}

/**
 * Upserts an active/draft seasonal event row used by visibility endpoints.
 *
 * @param {object} testEnv
 * @param {'member'|'admiral'} visibilityScope
 * @returns {Promise<void>}
 */
async function upsertSeasonalEvent(testEnv, visibilityScope) {
  await testEnv.EVENT_TRACK_DB.prepare(
    `
    INSERT OR REPLACE INTO seasonal_events (
      id,
      name,
      starts_at,
      ends_at,
      status,
      seasonal_visibility_scope,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
  `,
  )
    .bind(
      'test-seasonal',
      'Test Seasonal',
      '2026-01-01T00:00:00.000Z',
      '2099-01-01T00:00:00.000Z',
      'active',
      visibilityScope,
    )
    .run();
}

/**
 * Creates an authenticated cookie token.
 *
 * @param {object} testEnv
 * @param {string} discordId
 * @param {string[]} permissions
 * @returns {Promise<string>}
 */
async function seedAuthToken(testEnv, discordId, permissions = []) {
  await testEnv.AUTH_DB.prepare(
    "INSERT OR REPLACE INTO users (discord_id, username, created_at, updated_at) VALUES (?, ?, datetime('now'), datetime('now'))",
  )
    .bind(discordId, 'tester')
    .run();

  const sessionId = `sess-${discordId.slice(-6)}`;
  await testEnv.AUTH_DB.prepare(
    "INSERT OR REPLACE INTO sessions (id, discord_id, token_hash, expires_at) VALUES (?, ?, 'hash', '2099-01-01T00:00:00.000Z')",
  )
    .bind(sessionId, discordId)
    .run();

  await testEnv.AUTH_DB.prepare('DELETE FROM rbac_user_roles WHERE discord_id = ?')
    .bind(discordId)
    .run();
  for (const permissionName of permissions) {
    const roleId = `role_${permissionName}`;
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

  return createJWT(
    { sub: discordId, sid: sessionId, exp: Date.now() + 5 * 60_000 },
    testEnv.JWT_SECRET,
  );
}

describe('seasonal visibility access control', () => {
  it('returns normalized visibility scope from active event', async () => {
    const testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
    await initTestTables(testEnv);
    await upsertSeasonalEvent(testEnv, 'admiral');

    const request = new Request('https://api.example.com/clan/seasonal-event/visibility');
    const response = await worker.fetch(request, testEnv, createExecutionContext());
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.visibility_scope).toBe('admiral');
  });

  it('rejects visibility updates when unauthenticated', async () => {
    const testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
    await initTestTables(testEnv);
    await upsertSeasonalEvent(testEnv, 'member');

    const request = new Request('https://api.example.com/clan/seasonal-event/visibility', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ visibility_scope: 'admiral' }),
    });
    const response = await worker.fetch(request, testEnv, createExecutionContext());
    expect(response.status).toBe(401);
    const payload = await response.json();
    expect(payload.error).toBe('Not authenticated');
  });

  it('rejects visibility updates without admin-level permissions', async () => {
    const testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
    await initTestTables(testEnv);
    await upsertSeasonalEvent(testEnv, 'member');
    const token = await seedAuthToken(testEnv, '123456789012346001', []);

    const request = new Request('https://api.example.com/clan/seasonal-event/visibility', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `auth_token=${token}`,
      },
      body: JSON.stringify({ visibility_scope: 'admiral' }),
    });
    const response = await worker.fetch(request, testEnv, createExecutionContext());
    expect(response.status).toBe(403);
    const payload = await response.json();
    expect(payload.error).toBe('Forbidden');
  });

  it('allows manage_osrs users to update visibility scope', async () => {
    const testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
    await initTestTables(testEnv);
    await upsertSeasonalEvent(testEnv, 'member');
    const token = await seedAuthToken(testEnv, '123456789012346002', ['manage_osrs']);

    const updateReq = new Request('https://api.example.com/clan/seasonal-event/visibility', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `auth_token=${token}`,
      },
      body: JSON.stringify({ visibility_scope: 'admiral' }),
    });
    const updateRes = await worker.fetch(updateReq, testEnv, createExecutionContext());
    expect(updateRes.status).toBe(200);
    const updatePayload = await updateRes.json();
    expect(updatePayload.visibility_scope).toBe('admiral');

    const checkReq = new Request('https://api.example.com/clan/seasonal-event/visibility');
    const checkRes = await worker.fetch(checkReq, testEnv, createExecutionContext());
    const checkPayload = await checkRes.json();
    expect(checkPayload.visibility_scope).toBe('admiral');
  });
});

/**
 * Seeds exactly one seasonal event with the given scope / ended state.
 *
 * @param {object} testEnv
 * @param {{ id: string, visibilityScope: 'member'|'admiral', ended: boolean }} opts
 * @returns {Promise<void>}
 */
async function seedSeasonalReadEvent(testEnv, { id, visibilityScope, ended }) {
  await testEnv.EVENT_TRACK_DB.prepare('DELETE FROM seasonal_events').run();
  await testEnv.EVENT_TRACK_DB.prepare(
    `
    INSERT INTO seasonal_events (
      id, name, starts_at, ends_at, status, seasonal_visibility_scope, updated_at
    ) VALUES (?, ?, '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', ?, ?, datetime('now'))
  `,
  )
    .bind(id, `Seasonal ${id}`, ended ? 'ended' : 'active', visibilityScope)
    .run();
}

/** Viewer shapes for the read-access matrix. `null` = no cookie at all. */
const READ_VIEWERS = {
  anonymous: null,
  member: {},
  admiral: { roleNames: ['Admiral'] },
};

/**
 * scope × eventEnded × viewer → expected status on a seasonal read endpoint.
 * The `admiral` + ended + member cell checks that the ended-event relaxation never runs before
 * the scope check, which would let every signed-in user past an admiral lock.
 */
const READ_ACCESS_MATRIX = [
  { scope: 'member', ended: false, expect: { anonymous: 200, member: 200, admiral: 200 } },
  { scope: 'member', ended: true, expect: { anonymous: 401, member: 200, admiral: 200 } },
  { scope: 'admiral', ended: false, expect: { anonymous: 401, member: 403, admiral: 200 } },
  { scope: 'admiral', ended: true, expect: { anonymous: 401, member: 403, admiral: 200 } },
];

describe('seasonal read access: visibility scope × event ended', () => {
  for (const row of READ_ACCESS_MATRIX) {
    for (const [viewer, expectedStatus] of Object.entries(row.expect)) {
      const label = `scope=${row.scope} ended=${row.ended} viewer=${viewer}`;
      it(`seasonal read → ${expectedStatus} (${label})`, async () => {
        const baseEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
        await initTestTables(baseEnv);
        const slug = `${row.scope}-${row.ended ? 'ended' : 'live'}-${viewer}`;
        await seedSeasonalReadEvent(baseEnv, {
          id: `seasonal-matrix-${slug}`,
          visibilityScope: row.scope,
          ended: row.ended,
        });

        let token;
        let testEnv = baseEnv;
        if (READ_VIEWERS[viewer]) {
          const seeded = await seedAuthUser(baseEnv, {
            discordId: `matrix-${slug}`,
            ...READ_VIEWERS[viewer],
          });
          token = seeded.token;
          testEnv = seeded.env;
        }

        expect(await seasonalReadStatus(testEnv, token)).toBe(expectedStatus);
      });
    }
  }
});

describe('delve events and seasonal team access', () => {
  it('admiral scope admits is_seasonal_team_member, still blocks plain members', async () => {
    const baseEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
    await initTestTables(baseEnv);
    await seedSeasonalReadEvent(baseEnv, {
      id: 'seasonal-team-gate',
      visibilityScope: 'admiral',
      ended: false,
    });
    const team = await seedAuthUser(baseEnv, {
      discordId: 'team-gate-1',
      permissions: ['is_seasonal_team_member'],
    });
    const plain = await seedAuthUser(baseEnv, { discordId: 'team-gate-2' });
    expect(await seasonalReadStatus(team.env, team.token)).toBe(200);
    expect(await seasonalReadStatus(plain.env, plain.token)).toBe(403);
  });

  it('visibility reports event_type and ended for a delve event', async () => {
    const testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
    await initTestTables(testEnv);
    await testEnv.EVENT_TRACK_DB.prepare('DELETE FROM seasonal_events').run();
    await testEnv.EVENT_TRACK_DB.prepare(
      `
      INSERT INTO seasonal_events (id, name, starts_at, ends_at, status, seasonal_visibility_scope, event_type, updated_at)
      VALUES ('delve-vis', 'Delve', '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', 'active', 'member', 'delve', datetime('now'))
    `,
    ).run();
    const res = await worker.fetch(
      new Request('https://api.example.com/clan/seasonal-event/visibility'),
      testEnv,
      createExecutionContext(),
    );
    const payload = await res.json();
    expect(payload.event_type).toBe('delve');
    expect(payload.ended).toBe(false);
  });
});
