/**
 * Tests for lib/seasonalSignups.js against D1: eligibility, sign-ups, invites, groups and roster
 * search.
 */
import { env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { initTestTables } from './helpers.js';
import {
  answerInvite,
  disbandGroup,
  getMyStatus,
  getReport,
  invite,
  pruneDepartedSignups,
  searchRoster,
  signUp,
  signupWindow,
  staffAddToGroup,
  withdraw,
} from '../src/lib/seasonalSignups.js';

const db = () => env.EVENT_TRACK_DB;
const EVENT = {
  id: 'ev-signups',
  name: 'Delve Reforged',
  signups_open_at: '2026-12-02T15:00:00Z',
  signups_close_at: '2026-12-17T03:00:00Z',
  entry_cost_ingots: null,
};

let seq = 0;
async function member(
  discordId,
  nickname,
  { joined = '2024-05-01', banned = 0, blacklisted = 0, synced = '2026-11-28T00:00:00Z' } = {},
) {
  await db()
    .prepare(
      `INSERT INTO ironforged_members (id, discord_id, nickname, rsn_key, rank, joined_date, is_banned, is_blacklisted, synced_at)
       VALUES (?, ?, ?, ?, 'iron', ?, ?, ?, ?)`,
    )
    .bind(
      `m${++seq}`,
      discordId,
      nickname,
      nickname.toLowerCase().replace(/_/g, ' '),
      joined,
      banned,
      blacklisted,
      synced,
    )
    .run();
}
const ingots = (discordId, n, synced = '2026-11-28T01:00:00Z') =>
  db()
    .prepare(
      'INSERT INTO ironforged_ingots (member_id, discord_id, ingots, synced_at) VALUES (?, ?, ?, ?)',
    )
    .bind(`i${++seq}`, discordId, n, synced)
    .run();

/** Seeds and signs up `n` players d1..dn named P1..Pn. */
async function players(n, { signedUp = true } = {}) {
  for (let i = 1; i <= n; i++) {
    await member(`d${i}`, `P${i}`);
    if (signedUp) await signUp(db(), EVENT, `d${i}`);
  }
}
const groupOf = async (discordId) => (await getMyStatus(db(), EVENT, discordId)).group;
const rejects = (p, status, text) =>
  expect(p).rejects.toMatchObject({
    status,
    ...(text ? { message: expect.stringContaining(text) } : {}),
  });

beforeAll(() => initTestTables(env));
beforeEach(async () => {
  for (const t of [
    'seasonal_signups',
    'seasonal_signup_groups',
    'seasonal_signup_members',
    'ironforged_members',
    'ironforged_ingots',
  ]) {
    await db().prepare(`DELETE FROM ${t}`).run();
  }
});

describe('seasonal sign-up store', () => {
  it('signupWindow is before, open, closed', () => {
    const open = Date.parse(EVENT.signups_open_at);
    expect(signupWindow({}, open)).toBe('before');
    expect(signupWindow(EVENT, open - 1)).toBe('before');
    expect(signupWindow(EVENT, open)).toBe('open');
    expect(signupWindow(EVENT, Date.parse(EVENT.signups_close_at))).toBe('closed');
  });

  it('sign up requires a roster row not banned or blacklisted', async () => {
    await rejects(signUp(db(), EVENT, 'nobody'), 403, 'roster');
    await member('b', 'Banned', { banned: 1 });
    await rejects(signUp(db(), EVENT, 'b'), 403, 'banned');
    await member('bl', 'Black', { blacklisted: 1 });
    await rejects(signUp(db(), EVENT, 'bl'), 403, 'blacklisted');
    // The most recently synced row wins.
    await member('x', 'Old', { banned: 1, synced: '2026-01-01T00:00:00Z' });
    await member('x', 'New', { synced: '2026-11-01T00:00:00Z' });
    await signUp(db(), EVENT, 'x');
    expect((await getReport(db(), EVENT)).signups.map((s) => s.rsn)).toEqual(['New']);
  });

  it('sign up refuses someone who joined after open; empty joined_date passes and is flagged', async () => {
    await member('late', 'Late', { joined: '2026-12-03' });
    await rejects(signUp(db(), EVENT, 'late'), 403, 'joined');
    await member('sameday', 'Sameday', { joined: '2026-12-02' });
    await signUp(db(), EVENT, 'sameday');
    await member('unk', 'Unknown', { joined: '' });
    await signUp(db(), EVENT, 'unk');
    const rows = (await getReport(db(), EVENT)).signups;
    expect(rows.find((s) => s.rsn === 'Unknown').join_date_unknown).toBe(true);
    expect(rows.find((s) => s.rsn === 'Sameday').join_date_unknown).toBe(false);
  });

  it('sign up twice is 409', async () => {
    await players(1);
    await rejects(signUp(db(), EVENT, 'd1'), 409);
  });

  it('invite matches rsn loosely', async () => {
    await players(1);
    await member('im', 'iron man 1');
    await invite(db(), EVENT, 'd1', 'Iron_Man 1');
    const g = await groupOf('d1');
    expect(g.members).toMatchObject([
      { rsn: 'P1', state: 'leader' },
      { rsn: 'iron man 1', state: 'not_signed_up' },
    ]);
  });

  it('invite refuses an ineligible rsn', async () => {
    await players(1);
    await rejects(invite(db(), EVENT, 'd1', 'Ghost'), 404, 'Ghost');
    await member('late', 'Latecomer', { joined: '2026-12-10T00:00:00Z' });
    await rejects(invite(db(), EVENT, 'd1', 'latecomer'), 409, 'Latecomer');
  });

  it('invite refuses someone already accepted elsewhere', async () => {
    await players(3);
    await invite(db(), EVENT, 'd1', 'P3');
    const g1 = (await groupOf('d1')).id;
    await answerInvite(db(), EVENT, 'd3', g1, true);
    await rejects(invite(db(), EVENT, 'd2', 'P3'), 409, 'P3');
    // A leader elsewhere is refused too.
    await rejects(invite(db(), EVENT, 'd2', 'P1'), 409, 'P1');
  });

  it('a group caps at 5 including the leader', async () => {
    await players(6);
    for (let i = 2; i <= 5; i++) await invite(db(), EVENT, 'd1', `P${i}`);
    await rejects(invite(db(), EVENT, 'd1', 'P6'), 409, 'full');
    expect((await groupOf('d1')).members).toHaveLength(5);
  });

  it("accept cancels the player's other pending invites", async () => {
    await players(3);
    await invite(db(), EVENT, 'd1', 'P3');
    await invite(db(), EVENT, 'd2', 'P3');
    const s = await getMyStatus(db(), EVENT, 'd3');
    expect(s.invites).toHaveLength(2);
    const g1 = (await groupOf('d1')).id;
    await answerInvite(db(), EVENT, 'd3', g1, true);
    const after = await getMyStatus(db(), EVENT, 'd3');
    expect(after.invites).toEqual([]);
    expect(after.group.id).toBe(g1);
    expect((await groupOf('d2')).members.map((m) => m.rsn)).toEqual(['P2']);
  });

  it("a leader cannot accept another group's invite", async () => {
    await players(3);
    await invite(db(), EVENT, 'd1', 'P2');
    await invite(db(), EVENT, 'd2', 'P3');
    const g1 = (await groupOf('d1')).id;
    await rejects(answerInvite(db(), EVENT, 'd2', g1, true), 409, 'disband');
  });

  it('accept refuses a full group', async () => {
    await players(6);
    for (let i = 2; i <= 5; i++) await invite(db(), EVENT, 'd1', `P${i}`);
    const g = (await groupOf('d1')).id;
    for (let i = 2; i <= 5; i++) await answerInvite(db(), EVENT, `d${i}`, g, true);
    // A pending row past the cap (as a lost race would leave) cannot be accepted.
    await db()
      .prepare(
        `INSERT INTO seasonal_signup_members (group_id, event_id, rsn_key, rsn, state, invited_at) VALUES (?, ?, 'p6', 'P6', 'pending', ?)`,
      )
      .bind(g, EVENT.id, new Date().toISOString())
      .run();
    await rejects(answerInvite(db(), EVENT, 'd6', g, true), 409, 'full');
    await rejects(staffAddToGroup(db(), EVENT, g, 'p6'), 409, 'full');
  });

  it('accept after disband is 404 and leaves no member row', async () => {
    await players(2);
    await invite(db(), EVENT, 'd1', 'P2');
    const g = (await groupOf('d1')).id;
    await disbandGroup(db(), EVENT, g);
    await rejects(answerInvite(db(), EVENT, 'd2', g, true), 404);
    const { n } = await db().prepare('SELECT COUNT(*) AS n FROM seasonal_signup_members').first();
    expect(n).toBe(0);
  });

  it('withdraw as leader hands the group to the next member, pending invites stay', async () => {
    await players(4);
    await invite(db(), EVENT, 'd1', 'P2');
    await invite(db(), EVENT, 'd1', 'P3');
    await invite(db(), EVENT, 'd1', 'P4');
    const g = (await groupOf('d1')).id;
    await answerInvite(db(), EVENT, 'd3', g, true);
    await answerInvite(db(), EVENT, 'd2', g, true);
    await withdraw(db(), EVENT, 'd1');
    // P2 was invited before P3, so P2 is next even though P3 accepted first.
    expect((await groupOf('d2')).members).toMatchObject([
      { rsn: 'P2', state: 'leader' },
      { rsn: 'P3', state: 'accepted' },
      { rsn: 'P4', state: 'pending' },
    ]);
    expect((await groupOf('d2')).is_leader).toBe(true);
    expect(
      (
        await db()
          .prepare('SELECT leader_discord_id AS l FROM seasonal_signup_groups WHERE id = ?')
          .bind(g)
          .first()
      ).l,
    ).toBe('d2');
    // The new leader can run the group.
    await invite(db(), EVENT, 'd2', 'P1');
  });

  it('withdraw as leader with nobody accepted disbands', async () => {
    await players(2);
    await invite(db(), EVENT, 'd1', 'P2');
    await withdraw(db(), EVENT, 'd1');
    const counts = await db()
      .prepare(
        'SELECT (SELECT COUNT(*) FROM seasonal_signup_groups) AS g, (SELECT COUNT(*) FROM seasonal_signup_members) AS m, (SELECT COUNT(*) FROM seasonal_signups) AS s',
      )
      .first();
    expect(counts).toEqual({ g: 0, m: 0, s: 1 });
  });

  it('withdraw as member removes them from the group', async () => {
    await players(2);
    await invite(db(), EVENT, 'd1', 'P2');
    await answerInvite(db(), EVENT, 'd2', (await groupOf('d1')).id, true);
    await withdraw(db(), EVENT, 'd2');
    expect((await groupOf('d1')).members).toMatchObject([{ rsn: 'P1', state: 'leader' }]);
    expect((await getMyStatus(db(), EVENT, 'd2')).signed_up_at).toBeNull();
  });

  it('prune drops players who left the clan or were banned, and hands over their groups', async () => {
    await players(5);
    const open = Date.parse(EVENT.signups_open_at) + 1;
    await invite(db(), EVENT, 'd1', 'P2');
    await invite(db(), EVENT, 'd1', 'P3');
    const g = (await groupOf('d1')).id;
    await answerInvite(db(), EVENT, 'd2', g, true);
    await answerInvite(db(), EVENT, 'd3', g, true);
    await invite(db(), EVENT, 'd4', 'P5');
    // P1 (a leader) left the clan, P3 was banned; P5 left and only had a pending invite.
    await db().prepare("DELETE FROM ironforged_members WHERE discord_id IN ('d1','d5')").run();
    await db().prepare("UPDATE ironforged_members SET is_banned = 1 WHERE discord_id = 'd3'").run();
    const removed = await pruneDepartedSignups(db(), EVENT, open);
    expect(removed.map((r) => r.rsn).sort()).toEqual(['P1', 'P3', 'P5']);
    expect((await getReport(db(), EVENT)).signups.map((s) => s.rsn)).toEqual(['P2', 'P4']);
    expect((await groupOf('d2')).members).toMatchObject([{ rsn: 'P2', state: 'leader' }]);
    expect((await groupOf('d4')).members).toMatchObject([{ rsn: 'P4', state: 'leader' }]);
  });

  it('prune does nothing outside the sign-up window', async () => {
    await players(1);
    await db().prepare('DELETE FROM ironforged_members').run();
    expect(await pruneDepartedSignups(db(), EVENT, Date.parse(EVENT.signups_close_at))).toEqual([]);
    expect((await getReport(db(), EVENT)).signups).toHaveLength(1);
  });

  it('status shows pending, declined and not_signed_up states', async () => {
    await players(3);
    await member('d4', 'P4');
    for (const r of ['P2', 'P3', 'P4']) await invite(db(), EVENT, 'd1', r);
    await answerInvite(db(), EVENT, 'd3', (await groupOf('d1')).id, false);
    await ingots('d1', 70000);
    const s = await getMyStatus(db(), EVENT, 'd1');
    expect(s).toMatchObject({
      eligible: true,
      ingots: 70000,
      ingots_synced_at: '2026-11-28T01:00:00Z',
      cost: 50000,
      invites: [],
    });
    expect(s.signed_up_at).toBeTruthy();
    expect(s.group.members.map(({ rsn, state }) => ({ rsn, state }))).toEqual([
      { rsn: 'P1', state: 'leader' },
      { rsn: 'P2', state: 'pending' },
      { rsn: 'P3', state: 'declined' },
      { rsn: 'P4', state: 'not_signed_up' },
    ]);
    // An invitee sees the invite and its members once signed up.
    expect((await getMyStatus(db(), EVENT, 'd4')).invites).toEqual([]);
    await signUp(db(), EVENT, 'd4');
    const inv = (await getMyStatus(db(), EVENT, 'd4')).invites;
    expect(inv).toHaveLength(1);
    expect(inv[0]).toMatchObject({ group_id: s.group.id, leader_rsn: 'P1' });
    expect(inv[0].members[0]).toMatchObject({ rsn: 'P1', ingots: 70000, can_pay: true });
  });

  it('status gives each party member their latest ingots and can_pay, null when unknown', async () => {
    await players(3);
    await invite(db(), EVENT, 'd1', 'P2');
    await invite(db(), EVENT, 'd1', 'P3');
    await ingots('d1', 70000);
    await ingots('d2', 100, '2026-11-01T00:00:00Z');
    await ingots('d2', 49999, '2026-11-28T00:00:00Z');
    const { members } = (await getMyStatus(db(), EVENT, 'd1')).group;
    expect(members).toEqual([
      { rsn: 'P1', state: 'leader', ingots: 70000, can_pay: true },
      { rsn: 'P2', state: 'pending', ingots: 49999, can_pay: false },
      { rsn: 'P3', state: 'pending', ingots: null, can_pay: false },
    ]);
  });

  it('the staff report does not expose per-member ingots', async () => {
    await players(1);
    await ingots('d1', 70000);
    const { groups } = await getReport(db(), EVENT);
    expect(JSON.stringify(groups)).not.toContain('can_pay');
  });

  it('status group.is_leader is true only for the leader', async () => {
    await players(2);
    await invite(db(), EVENT, 'd1', 'P2');
    await answerInvite(db(), EVENT, 'd2', (await groupOf('d1')).id, true);
    expect((await groupOf('d1')).is_leader).toBe(true);
    expect((await groupOf('d2')).is_leader).toBe(false);
  });

  it('invite refuses a roster row with no linked Discord', async () => {
    await players(1);
    await member(null, 'NoDiscord');
    await rejects(
      invite(db(), EVENT, 'd1', 'NoDiscord'),
      409,
      "NoDiscord can't sign up: no Discord account linked on the roster",
    );
  });

  it('re-inviting a declined rsn says to remove them first', async () => {
    await players(2);
    await invite(db(), EVENT, 'd1', 'P2');
    await answerInvite(db(), EVENT, 'd2', (await groupOf('d1')).id, false);
    await rejects(
      invite(db(), EVENT, 'd1', 'P2'),
      409,
      'P2 declined — remove them first to invite again',
    );
  });

  it('report group_state prefers a later pending over an earlier declined', async () => {
    await players(3);
    await invite(db(), EVENT, 'd1', 'P3');
    await answerInvite(db(), EVENT, 'd3', (await groupOf('d1')).id, false);
    await invite(db(), EVENT, 'd2', 'P3');
    const p3 = (await getReport(db(), EVENT)).signups.find((s) => s.rsn === 'P3');
    expect(p3).toMatchObject({ group_id: (await groupOf('d2')).id, group_state: 'pending' });
  });

  it('report flags can_pay against cost and the ingot sync time', async () => {
    await players(3);
    await ingots('d1', 50000);
    await ingots('d2', 49999, '2026-11-20T00:00:00Z');
    await db()
      .prepare('UPDATE ironforged_members SET is_banned = 1 WHERE discord_id = ?')
      .bind('d3')
      .run();
    const r = await getReport(db(), { ...EVENT, entry_cost_ingots: 50000 });
    expect(r.event).toEqual({ id: EVENT.id, name: EVENT.name });
    expect(r.cost).toBe(50000);
    const by = Object.fromEntries(r.signups.map((s) => [s.rsn, s]));
    expect(by.P1).toMatchObject({
      ingots: 50000,
      can_pay: true,
      ingots_synced_at: '2026-11-28T01:00:00Z',
      roster_problem: null,
      rank: 'iron',
    });
    expect(by.P2).toMatchObject({
      ingots: 49999,
      can_pay: false,
      ingots_synced_at: '2026-11-20T00:00:00Z',
    });
    expect(by.P3).toMatchObject({ ingots: null, can_pay: false, roster_problem: 'banned' });
    const low = await getReport(db(), { ...EVENT, entry_cost_ingots: 100 });
    expect(low.signups.find((s) => s.rsn === 'P2').can_pay).toBe(true);
  });
});

describe('searchRoster', () => {
  it('finds eligible players by part of their name, prefix matches first, with signed-up flags', async () => {
    await member('a1', 'Iron Bob');
    await member('a2', 'Bobos');
    await member('a3', 'Big_Bob');
    await member('a4', 'Bob Banned', { banned: 1 });
    await member('a5', 'Bob Late', { joined: '2026-12-05' });
    await member(null, 'Bob NoDiscord');
    await member('a6', 'Someone Else');
    await signUp(db(), EVENT, 'a2');
    const hits = await searchRoster(db(), EVENT, 'bob');
    expect(hits.map((h) => h.rsn)).toEqual(['Bobos', 'Big_Bob', 'Iron Bob']);
    expect(hits.find((h) => h.rsn === 'Bobos').signed_up).toBe(true);
    expect(hits.find((h) => h.rsn === 'Iron Bob').signed_up).toBe(false);
  });

  it('needs 2 characters, treats % and _ literally-safe, and caps at 8', async () => {
    for (let i = 0; i < 10; i++) await member(`b${i}`, `Zed ${i}`);
    expect(await searchRoster(db(), EVENT, 'z')).toEqual([]);
    expect(await searchRoster(db(), EVENT, '%%')).toEqual([]);
    expect((await searchRoster(db(), EVENT, 'zed')).length).toBe(8);
    expect((await searchRoster(db(), EVENT, 'zed_1')).map((h) => h.rsn)).toEqual(['Zed 1']);
  });
});
