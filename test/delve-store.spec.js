/**
 * Tests for lib/delveStore.js against D1: board generation, claim counting and the viewer's team.
 */
import { env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { initTestTables } from './helpers.js';
import { insertDropInbox } from '../src/lib/dropInbox.js';
import {
  generateDelveBoards,
  getDelveBoard,
  getDelveClaimStatus,
  resolveViewerTeam,
  saveDelveTask,
} from '../src/lib/delveStore.js';
import { resolveRosterEventId } from '../src/lib/seasonalTeams.js';

const EV = 'delve-test';
const db = () => env.EVENT_TRACK_DB;

// One batch, not 135 saveDelveTask round trips: the slow version timed out on CI runners.
async function seedTasks(perRow = 15) {
  const stmts = [];
  for (let r = 1; r <= 9; r++) {
    const n = r === 3 ? perRow : 15;
    for (let i = 0; i < n; i++) {
      stmts.push(
        db()
          .prepare(
            'INSERT INTO delve_tasks (id, event_id, row_index, title, position) VALUES (?, ?, ?, ?, ?)',
          )
          .bind(`t-${r}-${i}`, EV, r, `Task ${r}-${i}`, i),
      );
    }
  }
  await db().batch(stmts);
}

beforeAll(async () => {
  await initTestTables(env);
});

beforeEach(async () => {
  await db().prepare('DELETE FROM delve_tasks').run();
  await db().prepare('DELETE FROM delve_boards').run();
  await db().prepare('DELETE FROM drop_inbox').run();
});

describe('delve boards', () => {
  it('generates 135 tiles per slot, each row a permutation of its pool', async () => {
    await seedTasks();
    const res = await generateDelveBoards(db(), EV, [0, 1], { onlyMissing: false });
    expect(res.generated).toEqual([0, 1]);
    for (const slot of [0, 1]) {
      const board = await getDelveBoard(db(), EV, slot);
      expect(board).toHaveLength(135);
      for (let r = 1; r <= 9; r++) {
        const ids = board
          .filter((b) => b.row_index === r)
          .map((b) => b.task_id)
          .sort();
        expect(ids).toEqual(Array.from({ length: 15 }, (_, i) => `t-${r}-${i}`).sort());
      }
    }
  });

  it('throws naming the row when a pool is not 15', async () => {
    await seedTasks(14);
    await expect(generateDelveBoards(db(), EV, [0], { onlyMissing: false })).rejects.toThrow(
      /row 3/,
    );
  });

  it('onlyMissing leaves an existing board unchanged', async () => {
    await seedTasks();
    await generateDelveBoards(db(), EV, [0], { onlyMissing: false });
    const before = await getDelveBoard(db(), EV, 0);
    const res = await generateDelveBoards(db(), EV, [0, 1], { onlyMissing: true });
    expect(res.generated).toEqual([1]);
    expect(await getDelveBoard(db(), EV, 0)).toEqual(before);
  });

  it('throws 409 when a task id belongs to another event', async () => {
    await saveDelveTask(db(), EV, { id: 'shared', row_index: 1, title: 'a' });
    await expect(
      saveDelveTask(db(), 'other-event', { id: 'shared', row_index: 1, title: 'b' }),
    ).rejects.toMatchObject({ status: 409 });
    await saveDelveTask(db(), EV, { id: 'shared', row_index: 2, title: 'a2' });
  });

  it('rejects bad tasks', async () => {
    await expect(saveDelveTask(db(), EV, { row_index: 10, title: 'x' })).rejects.toThrow();
    await expect(saveDelveTask(db(), EV, { row_index: 1, title: ' ' })).rejects.toThrow();
  });
});

describe('delve claims', () => {
  it('counts approved and pending claims per task; rejected and excluded rows drop out', async () => {
    const base = {
      rsn: 'a',
      boss: 'b',
      item: 'i',
      event_id: EV,
      team_slot: 1,
      delve_task_id: 't-1-0',
    };
    const a = await insertDropInbox(db(), base);
    const b = await insertDropInbox(db(), base);
    await insertDropInbox(db(), base);
    await db()
      .prepare("UPDATE drop_inbox SET reviewed_status = 'approved' WHERE id = ?")
      .bind(a)
      .run();
    await db()
      .prepare("UPDATE drop_inbox SET reviewed_status = 'rejected' WHERE id = ?")
      .bind(b)
      .run();
    expect((await getDelveClaimStatus(db(), EV, 1)).get('t-1-0')).toEqual({
      approved: 1,
      pending: 1,
      petApproved: 0,
      petPending: 0,
    });
    expect((await getDelveClaimStatus(db(), EV, 1, { excludeId: a })).get('t-1-0')).toEqual({
      approved: 0,
      pending: 1,
      petApproved: 0,
      petPending: 0,
    });
    expect((await getDelveClaimStatus(db(), EV, 2)).size).toBe(0);
  });

  it('required_count defaults to 1 and is validated', async () => {
    expect((await saveDelveTask(db(), EV, { row_index: 1, title: 'x' })).required_count).toBe(1);
    expect(
      (await saveDelveTask(db(), EV, { row_index: 1, title: 'y', required_count: 3 }))
        .required_count,
    ).toBe(3);
    await expect(
      saveDelveTask(db(), EV, { row_index: 1, title: 'z', required_count: 0 }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      saveDelveTask(db(), EV, { row_index: 1, title: 'z', required_count: 2.5 }),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe('resolveViewerTeam', () => {
  it('matches the roster by normalized RSN and returns null without one', async () => {
    const { eventId } = await resolveRosterEventId(env);
    await db().prepare('DELETE FROM clan_members').run();
    await db().prepare('DELETE FROM seasonal_teams WHERE event_id = ?').bind(eventId).run();
    const ins = db().prepare(
      'INSERT INTO seasonal_teams (event_id, slot, name, color, members_json) VALUES (?, ?, ?, ?, ?)',
    );
    await ins.bind(eventId, 0, 'A', null, JSON.stringify(['someone'])).run();
    await ins.bind(eventId, 1, 'B', '#ff0000', JSON.stringify(['y_u_m_e'])).run();
    const team = await resolveViewerTeam(env, { discord_id: '1', rsn: 'Y u m e' });
    expect(team).toMatchObject({ slot: 1, name: 'B', color: '#ff0000', rsn: 'Y u m e' });
    expect(await resolveViewerTeam(env, { discord_id: '1' })).toBeNull();
    // hyphens are real characters in OSRS names
    expect(await resolveViewerTeam(env, { discord_id: '1', rsn: 'Nobody' })).toBeNull();
    // no discord_id: falls back to users.rsn instead of throwing
    expect(await resolveViewerTeam(env, { rsn: 'y_u_m_e' })).toMatchObject({ slot: 1 });
  });
});
