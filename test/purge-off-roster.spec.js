/**
 * Tests POST /auth/admin/users/purge-off-roster and the on_roster flag on GET /auth/admin/users.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';

const ID = (n) => `40000000000000${String(n).padStart(4, '0')}`;
const STAFF = ID(1);
const NOBODY = ID(2);
const STRANGER = ID(3); // plain member, not on the roster
const BY_DISCORD = ID(4); // on the roster by discord id
const BY_RSN = ID(5); // roster entry has no discord link, matches by RSN key
const STAFFER = ID(6); // holds the staff role
const SUPER = ID(7);
const DEV = ID(8);
const GHOST = ID(9); // no site login at all

async function setup() {
  const base = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
  await initTestTables(base);
  const staff = await seedAuthUser(base, { discordId: STAFF, permissions: ['manage_users'] });
  const nobody = await seedAuthUser(base, { discordId: NOBODY });
  const stranger = await seedAuthUser(base, { discordId: STRANGER, roleNames: ['member'] });
  await seedAuthUser(base, { discordId: BY_DISCORD, roleNames: ['member'] });
  await seedAuthUser(base, { discordId: BY_RSN, roleNames: ['member'] });
  await seedAuthUser(base, { discordId: STAFFER, roleNames: ['member', 'staff'] });
  await seedAuthUser(base, { discordId: SUPER });
  await seedAuthUser(base, { discordId: DEV, roleNames: ['developer'] });
  await base.AUTH_DB.prepare("UPDATE users SET rsn = 'Iron_Mike' WHERE discord_id = ?")
    .bind(BY_RSN)
    .run();
  await base.EVENT_TRACK_DB.prepare('DELETE FROM clan_members').run();
  await base.EVENT_TRACK_DB.prepare('DELETE FROM ironforged_members').run();
  await base.EVENT_TRACK_DB.prepare(
    "INSERT INTO clan_members (discord_id, rsn, rank) VALUES (?, 'someone', 'member')",
  )
    .bind(BY_DISCORD)
    .run();
  await base.EVENT_TRACK_DB.prepare(
    "INSERT INTO ironforged_members (id, discord_id, nickname, rsn_key, synced_at) VALUES ('m1', NULL, 'Iron Mike', 'iron mike', '2026-12-01')",
  ).run();
  return {
    base: { ...base, SUPER_ADMIN_IDS: SUPER },
    staffToken: staff.token,
    nobodyToken: nobody.token,
    strangerToken: stranger.token,
  };
}

const post = (base, body, token) =>
  worker.fetch(
    apiRequest('/auth/admin/users/purge-off-roster', { method: 'POST', token, body }),
    base,
    createExecutionContext(),
  );
const exists = async (base, id) =>
  !!(await base.AUTH_DB.prepare('SELECT 1 AS x FROM users WHERE discord_id = ?').bind(id).first());
const ALL = [STRANGER, BY_DISCORD, BY_RSN, STAFFER, SUPER, DEV, GHOST];

describe('POST /auth/admin/users/purge-off-roster', () => {
  it('is gated: 401 signed out, 403 without manage_users', async () => {
    const { base, nobodyToken } = await setup();
    expect((await post(base, { discordIds: [STRANGER] })).status).toBe(401);
    expect((await post(base, { discordIds: [STRANGER] }, nobodyToken)).status).toBe(403);
    expect(await exists(base, STRANGER)).toBe(true);
  });

  it('rejects empty, malformed and over-cap lists', async () => {
    const { base, staffToken } = await setup();
    expect((await post(base, { discordIds: [] }, staffToken)).status).toBe(400);
    expect((await post(base, { discordIds: ['abc'] }, staffToken)).status).toBe(400);
    const many = Array.from({ length: 201 }, (_, i) => `5${String(i).padStart(17, '0')}`);
    expect((await post(base, { discordIds: many }, staffToken)).status).toBe(400);
  });

  it('dry run classifies but deletes nothing', async () => {
    const { base, staffToken } = await setup();
    const res = await post(base, { discordIds: ALL, dryRun: true }, staffToken);
    const body = await res.json();
    expect(body.dryRun).toBe(true);
    expect(body.purged.map((p) => p.discordId)).toEqual([STRANGER]);
    for (const id of ALL.filter((i) => i !== GHOST)) expect(await exists(base, id)).toBe(true);
  });

  it('purges only off-roster plain members and reports why the rest were skipped', async () => {
    const { base, staffToken } = await setup();
    const body = await (await post(base, { discordIds: ALL }, staffToken)).json();
    expect(body.purged.map((p) => p.discordId)).toEqual([STRANGER]);
    const reason = Object.fromEntries(body.skipped.map((s) => [s.discordId, s.reason]));
    expect(reason[BY_DISCORD]).toBe('on the clan roster');
    expect(reason[BY_RSN]).toBe('on the clan roster');
    expect(reason[STAFFER]).toBe('holds a staff or team role');
    expect(reason[SUPER]).toBe('super admin');
    expect(reason[DEV]).toBe('holds a protected role');
    expect(reason[GHOST]).toBe('no site login');
    expect(await exists(base, STRANGER)).toBe(false);
    const roles = await base.AUTH_DB.prepare(
      'SELECT COUNT(*) AS c FROM rbac_user_roles WHERE discord_id = ?',
    )
      .bind(STRANGER)
      .first();
    expect(roles.c).toBe(0);
    for (const id of [BY_DISCORD, BY_RSN, STAFFER, SUPER, DEV])
      expect(await exists(base, id)).toBe(true);
    const log = await base.AUTH_DB.prepare(
      "SELECT details FROM activity_logs WHERE action = 'purge_off_roster_logins'",
    ).first();
    expect(JSON.parse(log.details)).toMatchObject({ target: STRANGER, count: 1 });
  });

  it('signs a purged person out: their existing token stops authenticating', async () => {
    const { base, staffToken, strangerToken } = await setup();
    const me = () =>
      worker.fetch(
        apiRequest('/auth/me', { token: strangerToken }),
        base,
        createExecutionContext(),
      );
    expect((await (await me()).json()).authenticated).toBe(true);
    await post(base, { discordIds: [STRANGER] }, staffToken);
    expect((await (await me()).json()).authenticated).toBe(false);
  });
});

describe('GET /auth/admin/users on_roster', () => {
  it('matches by discord id and by RSN key, and is false otherwise', async () => {
    const { base, staffToken } = await setup();
    const res = await worker.fetch(
      apiRequest('/auth/admin/users', { token: staffToken }),
      base,
      createExecutionContext(),
    );
    const rows = Object.fromEntries(
      (await res.json()).users.map((u) => [u.discord_id, u.on_roster]),
    );
    expect(rows[BY_DISCORD]).toBe(true);
    expect(rows[BY_RSN]).toBe(true);
    expect(rows[STRANGER]).toBe(false);
  });
});
