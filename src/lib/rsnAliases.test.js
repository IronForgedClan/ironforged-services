/**
 * Unit test for linkedRsnKeys / findTeamByRsn: an RSN listed in the rsn.aliases config finds the team
 * of the Discord account's main RSN, and the other way round.
 */
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { initClanTables } from '../db/init.js';
import { findTeamByRsn, linkedRsnKeys } from './delveStore.js';

function fakeD1(sqlite = new DatabaseSync(':memory:')) {
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
  });
  return { prepare: (sql) => stmt(sql), batch: async (s) => Promise.all(s.map((x) => x.run())) };
}

async function setup(rosterName) {
  const sqlite = new DatabaseSync(':memory:');
  const db = fakeD1(sqlite);
  await initClanTables(db);
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS clan_app_config (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
    INSERT INTO clan_app_config (key, value) VALUES ('rsn.aliases', '{"357":["x flavored"]}');
    INSERT INTO clan_members (discord_id, rsn) VALUES ('357', 'flavored');
    INSERT INTO seasonal_events (id, name, status, starts_at, ends_at, event_type, seasonal_visibility_scope)
      VALUES ('ev1', 'Delve', 'active', '2026-12-01T00:00:00Z', '2026-12-31T00:00:00Z', 'delve', 'member');
    INSERT INTO seasonal_teams (event_id, slot, key, name, color, members_json)
      VALUES ('ev1', 1, 'a', 'Alpha', '#f00', '["${rosterName}","Bob"]'), ('ev1', 2, 'b', 'Beta', '#0f0', '["Cy"]');
  `);
  return { EVENT_TRACK_DB: db };
}

describe('rsn.aliases', () => {
  it('links the main RSN and its extras, and nothing else', async () => {
    const env = await setup('flavored');
    expect([...(await linkedRsnKeys(env.EVENT_TRACK_DB, 'X_Flavored'))].sort()).toEqual([
      'flavored',
      'x flavored',
    ]);
    expect([...(await linkedRsnKeys(env.EVENT_TRACK_DB, 'Bob'))]).toEqual(['bob']);
  });

  it('finds the team from either name, whichever one the roster lists', async () => {
    for (const roster of ['flavored', 'x flavored']) {
      const env = await setup(roster);
      for (const rsn of ['flavored', 'x flavored'])
        expect((await findTeamByRsn(env, rsn))?.slot, `${roster} / ${rsn}`).toBe(1);
      expect(await findTeamByRsn(env, 'Nobody')).toBeNull();
    }
  });
});
