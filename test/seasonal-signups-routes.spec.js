/**
 * Worker tests for the seasonal sign-up routes: window rules, the player flow and staff edits.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';

const db = () => env.EVENT_TRACK_DB;
const H = 3600e3;
const iso = (o) => new Date(Date.now() + o).toISOString();
const BASE = '/clan/seasonal-event/signups';
const P1 = '400000000000000001';
const P2 = '400000000000000002';
const STAFF = '400000000000000003';
let testEnv, t1, t2, ts;
const req = (path, token, method = 'GET', body) =>
  worker.fetch(apiRequest(path, { token, method, body }), testEnv, createExecutionContext());

async function setEvent(open, close) {
  await db().prepare('DELETE FROM seasonal_events').run();
  await db()
    .prepare(
      `INSERT INTO seasonal_events (id, name, starts_at, ends_at, status, event_type, seasonal_visibility_scope, signups_open_at, signups_close_at)
              VALUES ('ev-r', 'Secret Event', ?, ?, 'active', 'delve', 'member', ?, ?)`,
    )
    .bind(iso(10 * H), iso(20 * H), iso(open), iso(close))
    .run();
}
const roster = (id, name) =>
  db()
    .prepare(
      `INSERT INTO ironforged_members (id, discord_id, nickname, rsn_key, rank, joined_date, synced_at) VALUES (?, ?, ?, ?, 'iron', '2020-01-01', ?)`,
    )
    .bind(`m-${id}`, id, name, name.toLowerCase(), iso(0))
    .run();
const audits = async (action) =>
  (await env.AUTH_DB.prepare('SELECT * FROM activity_logs WHERE action = ?').bind(action).all())
    .results;

beforeAll(async () => {
  testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
  await initTestTables(testEnv);
  t1 = (await seedAuthUser(testEnv, { discordId: P1 })).token;
  t2 = (await seedAuthUser(testEnv, { discordId: P2 })).token;
  ts = (await seedAuthUser(testEnv, { discordId: STAFF, permissions: ['is_seasonal_team_member'] }))
    .token;
});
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
  await roster(P1, 'Alpha');
  await roster(P2, 'Bravo');
  await setEvent(-H, H);
});

describe('seasonal sign-up routes', () => {
  it('me before open shows the event so members can read it; the window comes from server time', async () => {
    await setEvent(H, 2 * H);
    const b = await (await req(`${BASE}/me`, t1)).json();
    expect(b.window).toBe('before');
    expect(b.event.name).toBe('Secret Event');
    expect(b.status).not.toBeNull();
    expect((await req(`${BASE}/me`, undefined)).status).toBe(401);
  });

  it('staff see me before open', async () => {
    await setEvent(H, 2 * H);
    const b = await (await req(`${BASE}/me`, ts)).json();
    expect(b.window).toBe('before');
    expect(b.event.name).toBe('Secret Event');
    expect(b.status).not.toBeNull();
  });

  it('an event with no sign-up dates has no sign-ups: members get 404 everywhere, staff still see it', async () => {
    await db()
      .prepare('UPDATE seasonal_events SET signups_open_at = NULL, signups_close_at = NULL')
      .run();
    for (const [path, method] of [
      ['/me', 'GET'],
      ['/roster?q=al', 'GET'],
      ['', 'POST'],
    ]) {
      expect((await req(`${BASE}${path}`, t1, method)).status, path || 'POST').toBe(404);
    }
    const staff = await (await req(`${BASE}/me`, ts)).json();
    expect(staff.event.name).toBe('Secret Event');
    expect((await req(`${BASE}/report`, ts)).status).toBe(200);
  });

  it('player writes are 409 before open and after close', async () => {
    for (const [o, c] of [
      [H, 2 * H],
      [-2 * H, -H],
    ]) {
      await setEvent(o, c);
      const r = await req(BASE, t1, 'POST');
      expect(r.status).toBe(409);
      expect((await r.json()).error).toContain('Sign-ups are not open');
    }
  });

  it('open window: sign up, invite, accept, non-leader cannot disband', async () => {
    expect((await req(BASE, t1, 'POST')).status).toBe(201);
    expect((await req(BASE, t2, 'POST')).status).toBe(201);
    expect((await req(`${BASE}/group/invites`, t1, 'POST', { rsn: 'Bravo' })).status).toBe(201);
    const me = await (await req(`${BASE}/me`, t2)).json();
    const gid = me.status.invites[0].group_id;
    expect((await req(`${BASE}/invites/${gid}`, t2, 'POST', { accept: true })).status).toBe(200);
    expect((await req(`${BASE}/group`, t2, 'DELETE')).status).toBe(403);
    expect((await req(`${BASE}/group/members/Bravo`, t2, 'DELETE')).status).toBe(403);
    expect((await req(`${BASE}/group/members/Bravo`, t1, 'DELETE')).status).toBe(200);
  });

  it('staff edits work after close and write audit rows', async () => {
    await req(BASE, t1, 'POST');
    await req(BASE, t2, 'POST');
    await req(`${BASE}/group/invites`, t1, 'POST', { rsn: 'Bravo' });
    const gid = (await (await req(`${BASE}/me`, t1)).json()).status.group.id;
    await setEvent(-2 * H, -H);
    const add = await req(`${BASE}/staff/groups/${gid}/members`, ts, 'POST', { rsn: 'Bravo' });
    expect(add.status, await add.text()).toBe(201);
    expect((await req(`${BASE}/staff/groups/${gid}/members/bravo`, ts, 'DELETE')).status).toBe(200);
    expect((await req(`${BASE}/staff/groups/${gid}`, ts, 'DELETE')).status).toBe(200);
    expect((await req(`${BASE}/staff/signups/${P2}`, ts, 'DELETE')).status).toBe(200);
    for (const a of ['staff_group_add', 'staff_group_remove', 'staff_disband', 'staff_remove']) {
      expect((await audits(`seasonal_signup.${a}`)).length, a).toBeGreaterThan(0);
    }
  });

  it('staff Update queues every applicant for the next ingot refresh', async () => {
    await req(BASE, t1, 'POST');
    await req(BASE, t2, 'POST');
    await db().prepare('DELETE FROM ironforged_ingot_priority').run();
    expect((await req(`${BASE}/staff/sync-ingots`, t1, 'POST')).status).toBe(403);
    const res = await req(`${BASE}/staff/sync-ingots`, ts, 'POST');
    expect(await res.json()).toEqual({ queued: 2 });
    const ids = (
      await db().prepare('SELECT member_id FROM ironforged_ingot_priority ORDER BY member_id').all()
    ).results.map((r) => r.member_id);
    expect(ids).toEqual([`m-${P1}`, `m-${P2}`]);
  });

  it('report is staff only', async () => {
    expect((await req(`${BASE}/report`, t1)).status).toBe(403);
    expect((await req(`${BASE}/report`, ts)).status).toBe(200);
  });

  it("another player's ingots never appear in my status", async () => {
    await db()
      .prepare(
        `INSERT INTO ironforged_ingots (member_id, discord_id, ingots, synced_at) VALUES ('i1', ?, 123456, ?)`,
      )
      .bind(P2, iso(0))
      .run();
    await req(BASE, t1, 'POST');
    await req(BASE, t2, 'POST');
    await req(`${BASE}/group/invites`, t1, 'POST', { rsn: 'Bravo' });
    const text = await (await req(`${BASE}/me`, t1)).text();
    expect(text).not.toContain('123456');
  });

  it('roster search: signed-in, open window (or staff), returns names and signed-up flags', async () => {
    const q = `${BASE}/roster?q=al`;
    expect(await (await req(q, t1)).json()).toEqual({
      players: [{ rsn: 'Alpha', signed_up: false }],
    });
    expect((await req(q, undefined)).status).toBe(401);
    await setEvent(H, 2 * H);
    expect((await req(q, t1)).status).toBe(409);
    expect((await req(q, ts)).status).toBe(200);
  });
});
