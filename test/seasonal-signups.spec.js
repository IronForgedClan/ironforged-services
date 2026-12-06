/**
 * Worker tests for the sign-up window and entry cost in the seasonal config.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';

const STAFF = '400000000000000002';
let testEnv;
let staffToken;
const call = (r) => worker.fetch(r, testEnv, createExecutionContext());
const put = (event) =>
  call(
    apiRequest('/clan/seasonal-event/config', {
      token: staffToken,
      method: 'PUT',
      body: { event: { id: 'signups-ev', status: 'active', ...event } },
    }),
  );
const get = async () =>
  (await (await call(apiRequest('/clan/seasonal-event/config', { token: staffToken }))).json())
    .event;

beforeAll(async () => {
  testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
  await initTestTables(testEnv);
  await testEnv.EVENT_TRACK_DB.prepare('DELETE FROM seasonal_events').run();
  staffToken = (
    await seedAuthUser(testEnv, { discordId: STAFF, permissions: ['is_seasonal_team_member'] })
  ).token;
});

describe('seasonal sign-ups config', () => {
  it('config saves and returns the sign-up window and cost', async () => {
    const res = await put({
      signups_open_at: '2026-12-02T15:00:00Z',
      signups_close_at: '2026-12-17T03:00:00Z',
      entry_cost_ingots: 50000,
    });
    expect(res.status).toBe(200);
    const ev = await get();
    expect(ev.signups_open_at).toBe('2026-12-02T15:00:00Z');
    expect(ev.signups_close_at).toBe('2026-12-17T03:00:00Z');
    expect(ev.entry_cost_ingots).toBe(50000);
    // Omitted fields keep their values.
    await put({ name: 'Renamed' });
    expect((await get()).entry_cost_ingots).toBe(50000);
  });

  it('the public visibility answer says whether the active event has sign-ups', async () => {
    const vis = async () =>
      (
        await (
          await call(new Request('https://api.example.com/clan/seasonal-event/visibility'))
        ).json()
      ).signups;
    await put({ signups_open_at: null, signups_close_at: null });
    expect(await vis()).toBe(false);
    await put({
      signups_open_at: '2026-12-02T15:00:00Z',
      signups_close_at: '2026-12-17T03:00:00Z',
    });
    expect(await vis()).toBe(true);
  });

  it('config refuses close before open', async () => {
    const res = await put({
      signups_open_at: '2026-12-10T00:00:00Z',
      signups_close_at: '2026-12-09T00:00:00Z',
    });
    expect(res.status).toBe(400);
  });

  it('config refuses a negative or non-integer cost', async () => {
    expect((await put({ entry_cost_ingots: -1 })).status).toBe(400);
    expect((await put({ entry_cost_ingots: 1.5 })).status).toBe(400);
  });
});
