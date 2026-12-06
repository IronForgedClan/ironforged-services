/**
 * Worker tests for the GET /clan/members permission gate.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';

/**
 * Runs GET /clan/members for a caller seeded with the given permissions.
 *
 * @param {string} discordId
 * @param {string[]} permissions
 * @returns {Promise<Response>}
 */
async function getMembers(discordId, permissions) {
  const baseEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
  await initTestTables(baseEnv);
  const { token, env: callerEnv } = await seedAuthUser(baseEnv, { discordId, permissions });
  return worker.fetch(apiRequest('/clan/members', { token }), callerEnv, createExecutionContext());
}

describe('GET /clan/members permission gate', () => {
  it('rejects unauthenticated callers', async () => {
    const testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
    await initTestTables(testEnv);
    const response = await worker.fetch(
      apiRequest('/clan/members'),
      testEnv,
      createExecutionContext(),
    );
    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe('Not authenticated');
  });

  it('rejects authenticated callers with none of the allowed permissions', async () => {
    const response = await getMembers('123456789012349001', ['view_attendance']);
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe('Forbidden');
  });

  // Read gate must stay aligned with the PUT /clan/seasonal-event/teams write gate
  // (canManageSeasonalIntegration), otherwise the staff team picker 403s for seasonal staff.
  it.each([
    ['manage_users', '123456789012349101'],
    ['view_admin', '123456789012349102'],
    ['manage_osrs', '123456789012349103'],
    ['is_seasonal_team_member', '123456789012349104'],
  ])('allows %s', async (permission, discordId) => {
    const response = await getMembers(discordId, [permission]);
    expect(response.status).toBe(200);
    expect(Array.isArray((await response.json()).members)).toBe(true);
  });
});
