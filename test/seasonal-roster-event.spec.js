/**
 * Tests for which event the seasonal roster belongs to, GET /plugins/seasonal/teams by event id,
 * and the public seasonal snapshot not leaking the roster key.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { initTestTables } from './helpers.js';
import { getActiveSeasonalEvent } from '../src/routes/clan/seasonalEvent.js';
import { resolveRosterEventId, saveSeasonalTeams } from '../src/lib/seasonalTeams.js';

const db = () => env.EVENT_TRACK_DB;
let testEnv;
let inboxId;
const call = (q = '') =>
  worker.fetch(
    new Request(`https://api.ironforged.gg/plugins/seasonal/teams${q}`),
    testEnv,
    createExecutionContext(),
  );

async function addEvent(id, status, { scope = 'member', updated = '2026-11-01 00:00:00' } = {}) {
  await db()
    .prepare(
      `INSERT INTO seasonal_events (id, name, starts_at, ends_at, status, event_type, seasonal_visibility_scope, updated_at)
       VALUES (?, ?, '2026-12-01T00:00:00Z', '2026-12-20T00:00:00Z', ?, 'delve', ?, ?)`,
    )
    .bind(id, `Event ${id}`, status, scope, updated)
    .run();
}

beforeAll(async () => {
  testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
  await initTestTables(testEnv);
  await db().prepare('DELETE FROM seasonal_events').run();
  inboxId = (await resolveRosterEventId(testEnv)).eventId;
});

beforeEach(async () => {
  await db().prepare('DELETE FROM seasonal_events').run();
});

describe('roster event', () => {
  it('falls back to the drop-inbox id when there is no seasonal event', async () => {
    expect(inboxId).toBeTruthy();
    expect((await resolveRosterEventId(testEnv)).eventId).toBe(inboxId);
  });

  it('follows the current seasonal event so every staff tab works on the same event', async () => {
    await addEvent('delve_s2', 'active');
    expect((await resolveRosterEventId(testEnv)).eventId).toBe('delve_s2');
  });

  it('picks a draft being set up over an event that already ended', async () => {
    await addEvent('past_event', 'ended', { updated: '2026-11-20 00:00:00' });
    await addEvent('delve_s2', 'draft', { updated: '2026-11-01 00:00:00' });
    expect((await getActiveSeasonalEvent(db()))?.id).toBe('delve_s2');
  });
});

describe('GET /plugins/seasonal/teams is keyed by the event id', () => {
  beforeEach(async () => {
    await addEvent('delve_s2', 'active', { scope: 'admiral' });
    await saveSeasonalTeams(db(), 'delve_s2', [{ slot: 1, name: 'Copper', members: ['Alpha'] }]);
    await saveSeasonalTeams(db(), inboxId, [{ slot: 1, name: 'Old roster', members: ['Bravo'] }]);
  });

  it('serves the roster to a plugin that names the current event, even while the site is locked', async () => {
    const body = await (await call('?event_id=DELVE_S2')).json();
    expect(body).toMatchObject({ ok: true, event_id: 'delve_s2' });
    expect(body.teams.map((t) => t.name)).toEqual(['Copper']);
  });

  for (const [label, q] of [
    ['no event id', ''],
    ['a wrong event id', '?event_id=nope'],
    ['another event id', `?event_id=${inboxId}`],
  ]) {
    it(`gives an empty roster for ${label}`, async () => {
      const res = await call(q);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ ok: true, teams: [] });
      expect(text).not.toMatch(/Copper|Alpha|Old roster|Bravo/);
    });
  }
});

describe('public seasonal snapshot', () => {
  it('never hands out the roster key (the event id players type into the plugin)', async () => {
    const res = await worker.fetch(
      new Request('https://api.ironforged.gg/plugins/seasonal'),
      testEnv,
      createExecutionContext(),
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(String((await resolveRosterEventId(testEnv)).eventId));
    const body = JSON.parse(text);
    for (const k of ['id', 'seasonal_event_id', 'plugin_keyword', 'event_key'])
      expect(body.event).not.toHaveProperty(k);
    expect(body).toHaveProperty('catalog');
  });
});
