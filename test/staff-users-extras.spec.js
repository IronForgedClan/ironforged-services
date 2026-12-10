/**
 * Tests the staff Users page extras: rank/role mismatch, login stats on the list, per-user audit route.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { computeRankMismatch } from '../src/lib/rankRoles.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';

const STAFF = '300000000000000001';
const TARGET = '300000000000000002';
const NOBODY = '300000000000000003';

describe('computeRankMismatch', () => {
  it('is null without a roster rank or with an unmapped one', () => {
    expect(computeRankMismatch(null, ['staff'])).toBeNull();
    expect(computeRankMismatch('', ['staff'])).toBeNull();
    expect(computeRankMismatch('prospect', ['staff'])).toBeNull();
  });

  it('reports missing and extra rank-derived roles only', () => {
    expect(computeRankMismatch('admiral', ['member', 'staff'])).toEqual({
      missing: ['admirals'],
      extra: ['staff'],
    });
  });

  it('ignores manual team roles and matches when the roles line up', () => {
    expect(computeRankMismatch('Staff', ['member', 'staff', 'events_team'])).toEqual({
      missing: [],
      extra: [],
    });
  });
});

async function setup() {
  const base = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
  await initTestTables(base);
  const staff = await seedAuthUser(base, { discordId: STAFF, permissions: ['manage_users'] });
  const nobody = await seedAuthUser(base, { discordId: NOBODY });
  await seedAuthUser(base, { discordId: TARGET, roleNames: ['member', 'staff'] });
  await base.AUTH_DB.prepare(
    "UPDATE users SET last_login_at = '2026-12-01 10:00:00', login_count = 7 WHERE discord_id = ?",
  )
    .bind(TARGET)
    .run();
  await base.EVENT_TRACK_DB.prepare(
    "INSERT OR REPLACE INTO clan_members (discord_id, rsn, rank) VALUES (?, 'tgt', 'admiral')",
  )
    .bind(TARGET)
    .run();
  return { base, staffToken: staff.token, nobodyToken: nobody.token };
}

const get = (base, path, token) =>
  worker.fetch(apiRequest(path, { token }), base, createExecutionContext());

describe('GET /auth/admin/users extras', () => {
  it('adds rank, rank_mismatch, last_login_at and login_count', async () => {
    const { base, staffToken } = await setup();
    const res = await get(base, '/auth/admin/users', staffToken);
    const row = (await res.json()).users.find((u) => u.discord_id === TARGET);
    expect(row.rank).toBe('admiral');
    expect(row.rank_mismatch).toEqual({ missing: ['admirals'], extra: ['staff'] });
    expect(row.last_login_at).toBe('2026-12-01 10:00:00');
    expect(row.login_count).toBe(7);
    const other = (await (await get(base, '/auth/admin/users', staffToken)).json()).users.find(
      (u) => u.discord_id === STAFF,
    );
    expect(other.rank).toBeNull();
    expect(other.rank_mismatch).toBeNull();
  });
});

describe('GET /auth/admin/users/:id/audit', () => {
  it('is gated like the other user routes', async () => {
    const { base, nobodyToken } = await setup();
    const path = `/auth/admin/users/${TARGET}/audit`;
    expect((await get(base, path)).status).toBe(401);
    expect((await get(base, path, nobodyToken)).status).toBe(403);
  });

  it('returns the newest 20 entries by or about the user, newest first', async () => {
    const { base, staffToken } = await setup();
    await base.AUTH_DB.prepare('DELETE FROM activity_logs').run();
    for (let i = 1; i <= 22; i++) {
      await base.AUTH_DB.prepare(
        'INSERT INTO activity_logs (discord_id, discord_username, action, details, timestamp) VALUES (?, ?, ?, ?, ?)',
      )
        .bind(
          i % 2 ? TARGET : STAFF,
          i % 2 ? 'tgt' : 'staff',
          `act_${i}`,
          i % 2 ? null : JSON.stringify({ target: TARGET }),
          `2026-12-01 10:00:${String(i).padStart(2, '0')}`,
        )
        .run();
    }
    await base.AUTH_DB.prepare(
      "INSERT INTO activity_logs (discord_id, discord_username, action, details) VALUES (?, 'x', 'unrelated', '{\"target\":\"1\"}')",
    )
      .bind(STAFF)
      .run();
    const res = await get(base, `/auth/admin/users/${TARGET}/audit`, staffToken);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.entries).toHaveLength(20);
    expect(body.entries[0]).toEqual({
      at: '2026-12-01 10:00:22',
      action: 'act_22',
      actor: 'staff',
      details: { target: TARGET },
    });
    expect(body.entries[1].action).toBe('act_21');
    expect(body.entries[1].details).toBeNull();
    expect(body.entries.some((e) => e.action === 'unrelated')).toBe(false);
  });
});
