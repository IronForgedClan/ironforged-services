/**
 * Worker tests for the seasonal config route: auth, validation and visibility normalisation.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { createJWT } from '../src/utils/jwt.js';
import { initAuthTables, initClanTables } from '../src/db/init.js';

/**
 * Initializes auth + clan tables required for seasonal config tests.
 *
 * @param {object} testEnv
 * @returns {Promise<void>}
 */
async function initTestTables(testEnv) {
  await initAuthTables(testEnv.AUTH_DB);
  await initClanTables(testEnv.EVENT_TRACK_DB);
}

/**
 * Seeds a caller and returns a signed auth cookie token.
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
    .bind(discordId, 'seasonal-config-tester')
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
      'INSERT OR IGNORE INTO rbac_roles (id, name, priority) VALUES (?, ?, 1)',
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

describe('seasonal config edge cases', () => {
  it('rejects config updates when unauthenticated', async () => {
    const testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
    await initTestTables(testEnv);

    const request = new Request('https://api.example.com/clan/seasonal-event/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: { id: 'seasonal-x' } }),
    });
    const response = await worker.fetch(request, testEnv, createExecutionContext());
    const payload = await response.json();
    expect(response.status).toBe(401);
    expect(payload.error).toBe('Not authenticated');
  });

  it('rejects config updates for users without manage permissions', async () => {
    const testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
    await initTestTables(testEnv);
    const token = await seedAuthToken(testEnv, '123456789012348001', []);

    const request = new Request('https://api.example.com/clan/seasonal-event/config', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `auth_token=${token}`,
      },
      body: JSON.stringify({ event: { id: 'seasonal-x' } }),
    });
    const response = await worker.fetch(request, testEnv, createExecutionContext());
    const payload = await response.json();
    expect(response.status).toBe(403);
    expect(payload.error).toBe('Forbidden');
  });

  it('validates missing event id in config payload', async () => {
    const testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
    await initTestTables(testEnv);
    const token = await seedAuthToken(testEnv, '123456789012348002', ['manage_osrs']);

    const request = new Request('https://api.example.com/clan/seasonal-event/config', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `auth_token=${token}`,
      },
      body: JSON.stringify({
        event: { name: 'No ID Event' },
        sheet_config: {},
      }),
    });
    const response = await worker.fetch(request, testEnv, createExecutionContext());
    const payload = await response.json();
    expect(response.status).toBe(400);
    expect(payload.error).toBe('event.id (or sheet_config.event_id) is required');
  });

  it('normalizes config seasonal visibility and persists via visibility endpoint', async () => {
    const testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
    await initTestTables(testEnv);
    const token = await seedAuthToken(testEnv, '123456789012348003', ['manage_osrs']);

    const putConfig = new Request('https://api.example.com/clan/seasonal-event/config', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `auth_token=${token}`,
      },
      body: JSON.stringify({
        event: {
          id: 'seasonal-config-edge',
          name: 'Seasonal Config Edge',
          seasonal_visibility_scope: 'ADMIRAL',
          status: 'active',
        },
        teams: [],
        team_members: [],
        milestones: [],
        drop_values: [],
        ingest_keys: [],
        greenlog_requirements: [],
        captain_abilities: [],
      }),
    });
    const putRes = await worker.fetch(putConfig, testEnv, createExecutionContext());
    const putPayload = await putRes.json();
    expect(putRes.status).toBe(200);
    expect(putPayload.success).toBe(true);

    const visibilityRes = await worker.fetch(
      new Request('https://api.example.com/clan/seasonal-event/visibility'),
      testEnv,
      createExecutionContext(),
    );
    const visibilityPayload = await visibilityRes.json();
    expect(visibilityRes.status).toBe(200);
    expect(visibilityPayload.visibility_scope).toBe('admiral');
  });
});
