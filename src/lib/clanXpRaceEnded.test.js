/**
 * Unit tests for XP race completion: stampXpRaceEndedAt and how writeXpRaceConfig treats `ended_at`.
 */

import { describe, expect, it } from 'vitest';
import {
  getXpRaceResponse,
  stampXpRaceEndedAt,
  writeXpRaceConfig,
  XP_RACE_SKILLS,
} from './clanXpRace.js';

const START = '2026-08-14T22:00:00.000Z';

/**
 * Minimal stand-in for the single `clan_xp_race_config` row, honouring the
 * `start_at = ? AND ended_at IS NULL` guards the real UPDATE relies on and
 * reporting `meta.changes` the way D1 does.
 *
 * @param {{ startAt?: string, endedAt?: string|null }} [row]
 */
function fakeDb(row = {}) {
  const state = { startAt: row.startAt ?? START, endedAt: row.endedAt ?? null };
  return {
    state,
    prepare() {
      return {
        bind(endedAt, startIso) {
          return {
            async run() {
              const match = state.startAt === startIso && state.endedAt === null;
              if (match) state.endedAt = endedAt;
              return { meta: { changes: match ? 1 : 0 } };
            },
          };
        },
      };
    },
  };
}

const ALL_CAPPED = [...XP_RACE_SKILLS];

describe('stampXpRaceEndedAt', () => {
  it('stamps on first detection when every tracked skill is capped', async () => {
    const db = fakeDb();
    const stamped = await stampXpRaceEndedAt(db, START, ALL_CAPPED);
    expect(stamped).toBeTruthy();
    expect(db.state.endedAt).toBe(stamped);
    // ISO-8601 UTC — the frontend localizes, the server does not.
    expect(stamped).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('never overwrites an existing ended_at on later passes', async () => {
    const existing = '2026-08-20T09:00:00.000Z';
    const db = fakeDb({ endedAt: existing });
    expect(await stampXpRaceEndedAt(db, START, ALL_CAPPED)).toBeNull();
    expect(db.state.endedAt).toBe(existing);
  });

  it('is idempotent across repeated detections', async () => {
    const db = fakeDb();
    const first = await stampXpRaceEndedAt(db, START, ALL_CAPPED);
    const second = await stampXpRaceEndedAt(db, START, ALL_CAPPED);
    const third = await stampXpRaceEndedAt(db, START, ALL_CAPPED);
    expect(first).toBeTruthy();
    expect(second).toBeNull();
    expect(third).toBeNull();
    expect(db.state.endedAt).toBe(first);
  });

  it('does not fire while any skill is still below cap', async () => {
    const db = fakeDb();
    const allButOne = ALL_CAPPED.slice(0, -1);
    expect(await stampXpRaceEndedAt(db, START, allButOne)).toBeNull();
    expect(db.state.endedAt).toBeNull();
  });

  it('does not fire for an empty or missing frozen list', async () => {
    const db = fakeDb();
    expect(await stampXpRaceEndedAt(db, START, [])).toBeNull();
    expect(await stampXpRaceEndedAt(db, START, undefined)).toBeNull();
    expect(db.state.endedAt).toBeNull();
  });

  it('will not stamp a race window other than the configured start_at', async () => {
    const db = fakeDb({ startAt: START });
    const stale = await stampXpRaceEndedAt(db, '2026-01-01T00:00:00.000Z', ALL_CAPPED);
    expect(stale).toBeNull();
    expect(db.state.endedAt).toBeNull();
  });
});

/**
 * Stub covering only the statements `writeXpRaceConfig` issues when `start_at` changes
 * (no scale change, so it does not reach the republish path). Records the values bound to
 * the config upsert so the test can assert what `ended_at` was actually written as.
 *
 * @param {{ start_at: string, xp_scale: number, visibility_scope: string, display_name: string, ended_at: string|null }|null} row
 */
function configWriteDb(row) {
  const upserts = [];
  return {
    upserts,
    prepare(sql) {
      const stmt = {
        _binds: [],
        bind(...args) {
          stmt._binds = args;
          return stmt;
        },
        async first() {
          return sql.includes('FROM clan_xp_race_config') ? row : null;
        },
        async run() {
          if (sql.includes('INSERT INTO clan_xp_race_config')) {
            const [start_at, xp_scale, visibility_scope, display_name, ended_at] = stmt._binds;
            upserts.push({ start_at, xp_scale, visibility_scope, display_name, ended_at });
          }
          return { meta: { changes: 1 } };
        },
      };
      return stmt;
    },
  };
}

const COMPLETED_ROW = {
  start_at: START,
  xp_scale: 1,
  visibility_scope: 'admiral',
  display_name: 'John Ironforged',
  ended_at: '2026-08-20T09:00:00.000Z',
};

describe('writeXpRaceConfig ended_at lifecycle', () => {
  it('clears ended_at when start_at changes so the next race is not born finished', async () => {
    const db = configWriteDb(COMPLETED_ROW);
    const saved = await writeXpRaceConfig(db, { startAt: '2026-09-01T18:00:00.000Z' });

    expect(saved.resetData).toBe(true);
    expect(saved.endedAt).toBeNull();
    expect(db.upserts).toHaveLength(1);
    expect(db.upserts[0].start_at).toBe('2026-09-01T18:00:00.000Z');
    expect(db.upserts[0].ended_at).toBeNull();
  });

  it('keeps ended_at when only the display name changes', async () => {
    const db = configWriteDb(COMPLETED_ROW);
    const saved = await writeXpRaceConfig(db, {
      startAt: START,
      displayName: 'Jane Ironforged',
    });

    expect(saved.resetData).toBe(false);
    expect(saved.endedAt).toBe(COMPLETED_ROW.ended_at);
    expect(db.upserts[0].ended_at).toBe(COMPLETED_ROW.ended_at);
    expect(db.upserts[0].display_name).toBe('Jane Ironforged');
  });

  it('starts a first-ever race with a null ended_at', async () => {
    const db = configWriteDb(null);
    const saved = await writeXpRaceConfig(db, { startAt: START });

    expect(saved.resetData).toBe(true);
    expect(saved.endedAt).toBeNull();
    expect(db.upserts[0].ended_at).toBeNull();
  });
});

/**
 * Stub for the read path: config row + the published snapshot blob in clan_app_config.
 * Locks the response contract the clan-skills end screen is built against.
 *
 * @param {string|null} endedAt
 */
function responseDb(endedAt) {
  const snapshot = {
    startAt: START,
    computedAt: '2026-08-20T09:00:00.000Z',
    memberCount: 508,
    trackedMembers: 508,
    contributorCount: 433,
    skills: XP_RACE_SKILLS.map((skill) => ({
      skill,
      xp: 13034431,
      frozen: true,
      level: 99,
      leaders: [],
    })),
    topContributors: [{ rsn: 'Alice', xp: 900000 }],
    frozenSkills: [...XP_RACE_SKILLS],
    frozenSkillCount: XP_RACE_SKILLS.length,
    totalGainedXp: 13034431 * XP_RACE_SKILLS.length,
    xpToMax: 0,
    xpScale: 1,
  };
  return {
    prepare(sql) {
      const stmt = {
        _binds: [],
        bind(...args) {
          stmt._binds = args;
          return stmt;
        },
        async first() {
          if (sql.includes('FROM clan_xp_race_config')) {
            return {
              start_at: START,
              xp_scale: 1,
              visibility_scope: 'admiral',
              display_name: 'John Ironforged',
              ended_at: endedAt,
            };
          }
          if (sql.includes('FROM clan_app_config')) {
            // SNAPSHOT_KEY -> published snapshot; every other key (sync state, model meta) absent.
            return stmt._binds[0] === 'clan_xp_race::snapshot'
              ? { value: JSON.stringify(snapshot) }
              : null;
          }
          return null;
        },
        async run() {
          return { meta: { changes: 0 } };
        },
      };
      return stmt;
    },
  };
}

describe('getXpRaceResponse completion contract', () => {
  it('reports completed with an ISO-8601 UTC endedAt once the race has ended', async () => {
    const ENDED = '2026-08-20T09:00:00.000Z';
    const res = await getXpRaceResponse(responseDb(ENDED));

    expect(res.status).toBe('completed');
    expect(res.endedAt).toBe(ENDED);
    expect(res.startAt).toBe(START);

    // Aggregates the summary needs.
    expect(res.totalGainedXp).toBe(13034431 * XP_RACE_SKILLS.length);
    expect(res.memberCount).toBe(508);
    expect(res.contributorCount).toBe(433);

    // Per-skill breakdown: counted XP + cap flag, one entry per tracked skill.
    expect(res.skills).toHaveLength(XP_RACE_SKILLS.length);
    expect(res.skills.every((s) => s.frozen === true)).toBe(true);
    expect(res.skills[0].xp).toBe(13034431);
    expect(res.frozenSkillCount).toBe(XP_RACE_SKILLS.length);
  });

  it('still reports ready while the race is running', async () => {
    const res = await getXpRaceResponse(responseDb(null));
    expect(res.status).toBe('ready');
    expect(res.endedAt).toBeNull();
  });
});
