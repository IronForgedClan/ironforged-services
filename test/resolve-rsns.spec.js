/**
 * Worker tests for POST /clan/resolve-rsns access (events team and brigadier+).
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';

// POST /clan/resolve-rsns maps RSNs to Discord identities for the staff Weekly Recap tool,
// so the server enforces the same gate as the page: events team and brigadier+.
let testEnv;
const tokens = {};
const resolve = (who) =>
  worker.fetch(
    apiRequest('/clan/resolve-rsns', {
      method: 'POST',
      token: tokens[who],
      body: { rsns: ['Some Name'] },
    }),
    testEnv,
    createExecutionContext(),
  );

beforeAll(async () => {
  testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
  await initTestTables(testEnv);
  const seed = async (key, id, opts) =>
    (tokens[key] = (await seedAuthUser(testEnv, { discordId: id, ...opts })).token);
  await seed('member', '410000000000000001', { roleNames: ['member'] });
  await seed('brigNoTeam', '410000000000000002', { roleNames: ['brigadier'] });
  await seed('recap', '410000000000000003', {
    roleNames: ['brigadier'],
    permissions: ['is_events_team_member'],
  });
});

describe('POST /clan/resolve-rsns access', () => {
  it('401 without a session', async () => {
    expect((await resolve('nobody')).status).toBe(401);
  });

  it('403 for a member without events team + brigadier', async () => {
    expect((await resolve('member')).status).toBe(403);
    expect((await resolve('brigNoTeam')).status).toBe(403);
  });

  it('200 for events team brigadier+', async () => {
    const res = await resolve('recap');
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty('map');
  });
});
