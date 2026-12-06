/**
 * Worker tests for the XP race (John Ironforged) staff routes: admiral+ rank is required, and no
 * permission stands in for it.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { createXpRaceTables } from '../src/db/init.js';
import { writeXpRaceConfig } from '../src/lib/clanXpRace.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';

/**
 * @param {object} testEnv
 * @returns {Promise<object>}
 */
async function baseEnv(testEnv = env) {
  const next = { ...testEnv, JWT_SECRET: testEnv.JWT_SECRET || 'test-jwt-secret' };
  await initTestTables(next);
  await createXpRaceTables(next.EVENT_TRACK_DB);
  await writeXpRaceConfig(next.EVENT_TRACK_DB, {
    startAt: '2026-01-01T00:00:00.000Z',
    xpScale: 1,
    visibilityScope: 'admiral',
    updatedBy: 'tests',
  });
  return next;
}

describe('xp-race config RBAC (admiral+ rank)', () => {
  it('GET /clan/xp-race/config → 401 when unauthenticated', async () => {
    const testEnv = await baseEnv();
    const res = await worker.fetch(
      apiRequest('/clan/xp-race/config'),
      testEnv,
      createExecutionContext(),
    );
    expect(res.status).toBe(401);
  });

  it('GET /clan/xp-race/config → 403 for member with manage_osrs but no admiral rank', async () => {
    const testEnv = await baseEnv();
    const { token, env: authedEnv } = await seedAuthUser(testEnv, {
      discordId: 'xp-race-perm-only',
      permissions: ['manage_osrs', 'manage_users', 'view_admin'],
      roleNames: ['staff'],
    });
    const res = await worker.fetch(
      apiRequest('/clan/xp-race/config', { token }),
      authedEnv,
      createExecutionContext(),
    );
    expect(res.status).toBe(403);
  });

  it('GET /clan/xp-race/config → 200 for admiral rank (no admin permissions)', async () => {
    const testEnv = await baseEnv();
    const { token, env: authedEnv } = await seedAuthUser(testEnv, {
      discordId: 'xp-race-admiral',
      roleNames: ['Admiral'],
    });
    const res = await worker.fetch(
      apiRequest('/clan/xp-race/config', { token }),
      authedEnv,
      createExecutionContext(),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.visibilityScope || body.visibility_scope).toBe('admiral');
    expect(body.startAt || body.start_at).toBeTruthy();
  });

  it('GET /clan/xp-race/config → 200 for marshal rank', async () => {
    const testEnv = await baseEnv();
    const { token, env: authedEnv } = await seedAuthUser(testEnv, {
      discordId: 'xp-race-marshal',
      roleNames: ['Marshals'],
    });
    const res = await worker.fetch(
      apiRequest('/clan/xp-race/config', { token }),
      authedEnv,
      createExecutionContext(),
    );
    expect(res.status).toBe(200);
  });

  it('PUT /clan/xp-race/config → 403 without admiral+ rank even with manage_osrs', async () => {
    const testEnv = await baseEnv();
    const { token, env: authedEnv } = await seedAuthUser(testEnv, {
      discordId: 'xp-race-put-denied',
      permissions: ['manage_osrs'],
    });
    const res = await worker.fetch(
      apiRequest('/clan/xp-race/config', {
        method: 'PUT',
        token,
        body: {
          startAt: '2026-02-01T00:00:00.000Z',
          visibilityScope: 'member',
        },
      }),
      authedEnv,
      createExecutionContext(),
    );
    expect(res.status).toBe(403);
  });

  it('PUT /clan/xp-race/config → 200 for admiral and persists visibility', async () => {
    const testEnv = await baseEnv();
    const { token, env: authedEnv } = await seedAuthUser(testEnv, {
      discordId: 'xp-race-put-ok',
      roleNames: ['admiral'],
    });
    const res = await worker.fetch(
      apiRequest('/clan/xp-race/config', {
        method: 'PUT',
        token,
        body: {
          startAt: '2026-03-15T12:00:00.000Z',
          xpScale: 1,
          visibilityScope: 'member',
        },
      }),
      authedEnv,
      createExecutionContext(),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.visibilityScope).toBe('member');
    expect(String(body.startAt)).toContain('2026-03-15');
  });

  it('POST /clan/xp-race/sync-tick → 403 for permission-only user', async () => {
    const testEnv = await baseEnv();
    const { token, env: authedEnv } = await seedAuthUser(testEnv, {
      discordId: 'xp-race-sync-denied',
      permissions: ['manage_osrs'],
    });
    const res = await worker.fetch(
      apiRequest('/clan/xp-race/sync-tick', {
        method: 'POST',
        token,
        body: { reset: false },
      }),
      authedEnv,
      createExecutionContext(),
    );
    expect(res.status).toBe(403);
  });
});

describe('xp-race snapshot RBAC under admiral visibility', () => {
  it('GET /clan/xp-race → 403 for plain member when scope is admiral', async () => {
    const testEnv = await baseEnv();
    const { token, env: authedEnv } = await seedAuthUser(testEnv, {
      discordId: 'xp-race-member',
      roleNames: ['member'],
    });
    const res = await worker.fetch(
      apiRequest('/clan/xp-race', { token }),
      authedEnv,
      createExecutionContext(),
    );
    expect(res.status).toBe(403);
  });

  it('GET /clan/xp-race → 200 for admiral when scope is admiral', async () => {
    const testEnv = await baseEnv();
    const { token, env: authedEnv } = await seedAuthUser(testEnv, {
      discordId: 'xp-race-snap-admiral',
      roleNames: ['admirals'],
    });
    const res = await worker.fetch(
      apiRequest('/clan/xp-race', { token }),
      authedEnv,
      createExecutionContext(),
    );
    expect(res.status).toBe(200);
  });

  it('GET /clan/xp-race → 403 for manage_osrs without admiral rank when scope is admiral', async () => {
    const testEnv = await baseEnv();
    const { token, env: authedEnv } = await seedAuthUser(testEnv, {
      discordId: 'xp-race-snap-perm',
      permissions: ['manage_osrs'],
    });
    const res = await worker.fetch(
      apiRequest('/clan/xp-race', { token }),
      authedEnv,
      createExecutionContext(),
    );
    expect(res.status).toBe(403);
  });
});
