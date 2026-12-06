/**
 * Worker tests for the staff Delve routes: access gate, task CRUD and locking, board generation,
 * live view, inbox review, board size, icons, bulk tasks, debug reset, and related seasonal config.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';
import { generateDelveBoards, getDelveBoard, saveDelveTask } from '../src/lib/delveStore.js';
import { resolveRosterEventId, saveSeasonalTeams } from '../src/lib/seasonalTeams.js';

const MEMBER = '300000000000000001';
const STAFF = '300000000000000002';
const db = () => env.EVENT_TRACK_DB;
const H = 3600e3;
let EV;
let testEnv;
let memberToken;
let staffToken;

const iso = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();
const call = (r) => worker.fetch(r, testEnv, createExecutionContext());
const req = (path, token, method = 'GET', body) => call(apiRequest(path, { token, method, body }));
const BASE = '/clan/seasonal-event/delve';
const listTasks = async () => (await (await req(`${BASE}/tasks`, staffToken)).json()).tasks;

async function setEvent({ starts = -H, ends = H, type = 'delve' } = {}) {
  await db().prepare('DELETE FROM seasonal_events').run();
  await db()
    .prepare(
      `INSERT INTO seasonal_events (id, name, starts_at, ends_at, status, event_type, seasonal_visibility_scope)
       VALUES (?, 'Delve', ?, ?, 'active', ?, 'member')`,
    )
    .bind(EV, iso(starts), iso(ends), type)
    .run();
}

// One batch, not 135 saveDelveTask round trips: the slow version timed out on CI runners.
async function seedTasks() {
  const stmts = [];
  for (let r = 1; r <= 9; r++) {
    for (let i = 0; i < 15; i++) {
      stmts.push(
        db()
          .prepare(
            'INSERT INTO delve_tasks (id, event_id, row_index, title, position) VALUES (?, ?, ?, ?, ?)',
          )
          .bind(`t-${r}-${i}`, EV, r, `T-${r}-${i}`, i),
      );
    }
  }
  await db().batch(stmts);
}

const insertClaim = (id, slot, taskId, status = 'pending') =>
  db()
    .prepare(
      `INSERT INTO drop_inbox (id, rsn, boss, item, source, reviewed_status, event_id, team_slot, delve_task_id, created_at)
       VALUES (?, 'x', 'b', 'i', 'web', ?, ?, ?, ?, datetime('now'))`,
    )
    .bind(id, status, EV, slot, taskId)
    .run();

beforeAll(async () => {
  testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
  await initTestTables(testEnv);
  EV = (await resolveRosterEventId(testEnv)).eventId;
  memberToken = (await seedAuthUser(testEnv, { discordId: MEMBER })).token;
  staffToken = (
    await seedAuthUser(testEnv, { discordId: STAFF, permissions: ['is_seasonal_team_member'] })
  ).token;
});

beforeEach(async () => {
  for (const t of ['delve_tasks', 'delve_boards', 'drop_inbox'])
    await db().prepare(`DELETE FROM ${t}`).run();
  await saveSeasonalTeams(db(), EV, [
    { slot: 1, name: 'Team A', color: '#ff0000', members: ['Alpha'] },
    { slot: 2, name: 'Team B', color: '#0000ff', members: ['Bravo'] },
  ]);
  await setEvent();
});

describe('delve staff gate', () => {
  it('plain member gets 403 on every staff route, anonymous 401', async () => {
    const routes = [
      ['GET', `${BASE}/tasks`],
      ['POST', `${BASE}/tasks`],
      ['PUT', `${BASE}/tasks/x`],
      ['DELETE', `${BASE}/tasks/x`],
      ['POST', `${BASE}/boards/generate`],
      ['GET', `${BASE}/live`],
    ];
    for (const [m, p] of routes) {
      const body = m === 'POST' || m === 'PUT' ? {} : undefined;
      expect((await req(p, memberToken, m, body)).status, `${m} ${p}`).toBe(403);
      expect((await req(p, undefined, m, body)).status, `${m} ${p}`).toBe(401);
    }
  });
});

describe('delve tasks CRUD', () => {
  it('create, list, update, delete', async () => {
    await setEvent({ starts: H, ends: 2 * H });
    const created = await req(`${BASE}/tasks`, staffToken, 'POST', {
      row_index: 2,
      title: 'Kill it',
    });
    expect(created.status).toBe(201);
    const { id } = await created.json();
    expect(
      (await req(`${BASE}/tasks`, staffToken, 'POST', { row_index: 99, title: 'x' })).status,
    ).toBe(400);
    expect(
      (await req(`${BASE}/tasks/${id}`, staffToken, 'PUT', { row_index: 3, title: 'Renamed' }))
        .status,
    ).toBe(200);
    const list = await (await req(`${BASE}/tasks`, staffToken)).json();
    expect(list.tasks).toEqual([expect.objectContaining({ id, row_index: 3, title: 'Renamed' })]);
    expect((await req(`${BASE}/tasks/${id}`, staffToken, 'DELETE')).status).toBe(200);
    expect((await req(`${BASE}/tasks/${id}`, staffToken, 'DELETE')).status).toBe(404);
  });
});

describe('delve task lock after start', () => {
  it('DELETE and row change are 409 once started; title edit is fine', async () => {
    await seedTasks();
    const url = `${BASE}/tasks/t-1-0`;
    expect((await req(url, staffToken, 'DELETE')).status).toBe(409);
    const moved = await req(url, staffToken, 'PUT', { row_index: 2, title: 'T-1-0' });
    expect(moved.status).toBe(409);
    expect((await moved.json()).error).toBe('Tasks are locked once the event starts');
    expect((await req(url, staffToken, 'PUT', { row_index: 1, title: 'Renamed' })).status).toBe(
      200,
    );
  });

  it('staging never locks: delete, row move and the list flag all stay open after the start', async () => {
    await seedTasks();
    const staging = { ...testEnv, ENVIRONMENT: 'staging' };
    const sreq = (path, method = 'GET', body) =>
      worker.fetch(
        apiRequest(path, { token: staffToken, method, body }),
        staging,
        createExecutionContext(),
      );
    expect((await (await sreq(`${BASE}/tasks`)).json()).locked).toBe(false);
    expect((await sreq(`${BASE}/tasks/t-2-0`, 'DELETE')).status).toBe(200);
    expect(
      (await sreq(`${BASE}/tasks/t-1-0`, 'PUT', { row_index: 2, title: 'T-1-0' })).status,
    ).toBe(200);
  });
});

describe('delve generate', () => {
  it('400 when a row has 14 tasks', async () => {
    await seedTasks();
    await db().prepare("DELETE FROM delve_tasks WHERE id = 't-4-0'").run();
    expect((await req(`${BASE}/boards/generate`, staffToken, 'POST', {})).status).toBe(400);
  });

  it('before start regenerates all teams', async () => {
    await seedTasks();
    await setEvent({ starts: H, ends: 2 * H });
    const res = await req(`${BASE}/boards/generate`, staffToken, 'POST', {});
    expect(res.status).toBe(200);
    expect((await res.json()).generated).toEqual([1, 2]);
  });

  it('unparseable starts_at is treated as started: existing boards stay put', async () => {
    await seedTasks();
    await generateDelveBoards(db(), EV, [1]);
    const before = JSON.stringify(await getDelveBoard(db(), EV, 1));
    await db().prepare("UPDATE seasonal_events SET starts_at = 'not-a-date'").run();
    const res = await req(`${BASE}/boards/generate`, staffToken, 'POST', {});
    expect(res.status).toBe(200);
    expect((await res.json()).generated).toEqual([2]);
    expect(JSON.stringify(await getDelveBoard(db(), EV, 1))).toBe(before);
  });

  it('after start keeps existing boards byte-identical and fills a missing slot', async () => {
    await seedTasks();
    await generateDelveBoards(db(), EV, [1]);
    const before = JSON.stringify(await getDelveBoard(db(), EV, 1));
    const res = await req(`${BASE}/boards/generate`, staffToken, 'POST', {});
    expect((await res.json()).generated).toEqual([2]);
    expect(JSON.stringify(await getDelveBoard(db(), EV, 1))).toBe(before);
    expect(await getDelveBoard(db(), EV, 2)).toHaveLength(135);
  });
});

describe('delve live', () => {
  it('returns every team with counts, also after ends_at', async () => {
    await seedTasks();
    await generateDelveBoards(db(), EV, [1, 2]);
    const b = await getDelveBoard(db(), EV, 1);
    const r1 = b.find((x) => x.row_index === 1 && x.col_index === 0).task_id;
    const r2 = b.find((x) => x.row_index === 2 && x.col_index === 0).task_id;
    await insertClaim('c1', 1, r1, 'approved');
    await insertClaim('c2', 1, r2, 'pending');
    await setEvent({ starts: -3 * H, ends: -H });
    const res = await req(`${BASE}/live`, staffToken);
    expect(res.status).toBe(200);
    const { teams } = await res.json();
    expect(teams.map((t) => t.slot)).toEqual([1, 2]);
    expect(teams[0]).toMatchObject({
      name: 'Team A',
      color: '#ff0000',
      completed_count: 1,
      deepest_row: 1,
      pending_count: 1,
    });
    expect(teams[0].tiles).toHaveLength(135);
    expect(teams[0].tiles.every((t) => t.task?.title)).toBe(true);
    expect(teams[1]).toMatchObject({ completed_count: 0, deepest_row: 0, pending_count: 0 });
  });

  it('404 when the active event is not delve', async () => {
    await setEvent({ type: 'titan' });
    expect((await req(`${BASE}/live`, staffToken)).status).toBe(404);
  });
});

describe('inbox review guard and filter', () => {
  it('approving a re-locked tile is 409 and stays pending', async () => {
    await seedTasks();
    await generateDelveBoards(db(), EV, [1]);
    const b = await getDelveBoard(db(), EV, 1);
    const row2 = b.find((x) => x.row_index === 2 && x.col_index === 5).task_id;
    await insertClaim('lk', 1, row2, 'pending');
    const res = await req('/clan/drop-inbox/lk', staffToken, 'PATCH', { status: 'approved' });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('Tile is locked');
    const row = await db()
      .prepare("SELECT reviewed_status FROM drop_inbox WHERE id = 'lk'")
      .first();
    expect(row.reviewed_status).toBe('pending');
    // Rejecting is unaffected, and a row-1 tile approves fine.
    expect(
      (await req('/clan/drop-inbox/lk', staffToken, 'PATCH', { status: 'rejected' })).status,
    ).toBe(200);
    const row1 = b.find((x) => x.row_index === 1 && x.col_index === 0).task_id;
    await insertClaim('ok', 1, row1, 'pending');
    expect(
      (await req('/clan/drop-inbox/ok', staffToken, 'PATCH', { status: 'approved' })).status,
    ).toBe(200);
  });

  it('approving past required_count is 409 Tile already complete', async () => {
    await seedTasks();
    await generateDelveBoards(db(), EV, [1]);
    const t = (await getDelveBoard(db(), EV, 1)).find(
      (x) => x.row_index === 1 && x.col_index === 0,
    ).task_id;
    await insertClaim('first', 1, t, 'pending');
    await insertClaim('extra', 1, t, 'pending');
    expect(
      (await req('/clan/drop-inbox/first', staffToken, 'PATCH', { status: 'approved' })).status,
    ).toBe(200);
    const res = await req('/clan/drop-inbox/extra', staffToken, 'PATCH', { status: 'approved' });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('Tile already complete');
    expect(
      (await req('/clan/drop-inbox/extra', staffToken, 'PATCH', { status: 'rejected' })).status,
    ).toBe(200);
  });

  it('a 3-count tile completes and unlocks below only on the third approval', async () => {
    await seedTasks();
    await saveDelveTask(db(), EV, { id: 't-1-0', row_index: 1, title: 'T-1-0', required_count: 3 });
    await generateDelveBoards(db(), EV, [1]);
    const board = await getDelveBoard(db(), EV, 1);
    const top = board.find((x) => x.task_id === 't-1-0');
    const below = board.find((x) => x.row_index === 2 && x.col_index === top.col_index);
    for (const id of ['a', 'b', 'c']) await insertClaim(id, 1, 't-1-0', 'pending');
    await insertClaim('low', 1, below.task_id, 'pending');
    for (const id of ['a', 'b'])
      expect(
        (await req(`/clan/drop-inbox/${id}`, staffToken, 'PATCH', { status: 'approved' })).status,
      ).toBe(200);
    expect(
      (await req('/clan/drop-inbox/low', staffToken, 'PATCH', { status: 'approved' })).status,
    ).toBe(409);
    const live = await (await req(`${BASE}/live`, staffToken)).json();
    const tile = live.teams[0].tiles.find((x) => x.task.id === 't-1-0');
    expect(tile.state).toBe('pending');
    expect(tile.progress).toEqual({ approved: 2, pending: 1, required: 3, pet: null });
    expect(
      (await req('/clan/drop-inbox/c', staffToken, 'PATCH', { status: 'approved' })).status,
    ).toBe(200);
    expect(
      (await req('/clan/drop-inbox/low', staffToken, 'PATCH', { status: 'approved' })).status,
    ).toBe(200);
  });

  it('an approved pet completes a 3-count tile and opens the tile below; a second pet in the row is refused', async () => {
    await seedTasks();
    await saveDelveTask(db(), EV, { id: 't-1-0', row_index: 1, title: 'T-1-0', required_count: 3 });
    await generateDelveBoards(db(), EV, [1]);
    const board = await getDelveBoard(db(), EV, 1);
    const top = board.find((x) => x.task_id === 't-1-0');
    const below = board.find((x) => x.row_index === 2 && x.col_index === top.col_index);
    const other = board.find((x) => x.row_index === 1 && x.task_id !== 't-1-0');
    await insertClaim('pet', 1, 't-1-0', 'pending');
    await insertClaim('pet2', 1, other.task_id, 'pending');
    await db().prepare("UPDATE drop_inbox SET delve_pet = 1 WHERE id IN ('pet','pet2')").run();
    await insertClaim('low', 1, below.task_id, 'pending');
    expect(
      (await req('/clan/drop-inbox/pet', staffToken, 'PATCH', { status: 'approved' })).status,
    ).toBe(200);
    const live = await (await req(`${BASE}/live`, staffToken)).json();
    expect(live.teams[0].tiles.find((x) => x.task.id === 't-1-0').state).toBe('completed');
    expect(
      (await req('/clan/drop-inbox/low', staffToken, 'PATCH', { status: 'approved' })).status,
    ).toBe(200);
    const res = await req('/clan/drop-inbox/pet2', staffToken, 'PATCH', { status: 'approved' });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('Pet already used in this row');
  });

  it('a row with shuffle off is laid out in upload order for every team', async () => {
    await setEvent({ starts: H });
    const tasks = Array.from({ length: 135 }, (_, i) => ({
      row_index: Math.floor(i / 15) + 1,
      title: `O-${i}`,
    }));
    expect((await req(`${BASE}/tasks/bulk`, staffToken, 'POST', { tasks })).status).toBe(201);
    expect((await req(`${BASE}/rows/1`, staffToken, 'PUT', { shuffle: false })).status).toBe(200);
    expect((await req(`${BASE}/rows/1`, staffToken, 'PUT', { shuffle: 'no' })).status).toBe(400);
    expect((await req(`${BASE}/rows/1`, memberToken, 'PUT', { shuffle: false })).status).toBe(403);
    expect((await (await req(`${BASE}/tasks`, staffToken)).json()).fixed_rows).toEqual([1]);
    expect((await req(`${BASE}/boards/generate`, staffToken, 'POST', {})).status).toBe(200);
    const list = (await (await req(`${BASE}/tasks`, staffToken)).json()).tasks;
    const byId = new Map(list.map((t) => [t.id, t.title]));
    for (const slot of [1, 2]) {
      const row1 = (await getDelveBoard(db(), EV, slot))
        .filter((x) => x.row_index === 1)
        .sort((a, b) => a.col_index - b.col_index);
      expect(row1.map((x) => byId.get(x.task_id))).toEqual(
        Array.from({ length: 15 }, (_, i) => `O-${i}`),
      );
    }
  });

  it('a full row refuses another task or a move into it; GET tasks reports the lock', async () => {
    await setEvent({ starts: H });
    await seedTasks();
    const add = await req(`${BASE}/tasks`, staffToken, 'POST', {
      row_index: 1,
      title: 'sixteenth',
    });
    expect(add.status).toBe(409);
    expect((await add.json()).error).toMatch(/row 1 is full/);
    expect(
      (await req(`${BASE}/tasks/t-2-0`, staffToken, 'PUT', { row_index: 1, title: 'T-2-0' }))
        .status,
    ).toBe(409);
    expect(
      (await req(`${BASE}/tasks/t-1-0`, staffToken, 'PUT', { row_index: 1, title: 'renamed' }))
        .status,
    ).toBe(200);
    expect((await (await req(`${BASE}/tasks`, staffToken)).json()).locked).toBe(false);
    await setEvent();
    expect((await (await req(`${BASE}/tasks`, staffToken)).json()).locked).toBe(true);
  });

  it('row order route: exact ids reorder, anything else 400, 409 after start, member 403', async () => {
    await setEvent({ starts: H });
    await seedTasks();
    const row1 = (await listTasks()).filter((t) => t.row_index === 1).map((t) => t.id);
    const reversed = [...row1].reverse();
    expect(
      (await req(`${BASE}/rows/1/order`, staffToken, 'PUT', { task_ids: reversed })).status,
    ).toBe(200);
    expect((await listTasks()).filter((t) => t.row_index === 1).map((t) => t.id)).toEqual(reversed);
    expect(
      (await req(`${BASE}/rows/1/order`, staffToken, 'PUT', { task_ids: reversed.slice(1) }))
        .status,
    ).toBe(400);
    expect(
      (
        await req(`${BASE}/rows/1/order`, staffToken, 'PUT', {
          task_ids: [...reversed.slice(1), 't-2-0'],
        })
      ).status,
    ).toBe(400);
    expect(
      (await req(`${BASE}/rows/1/order`, memberToken, 'PUT', { task_ids: reversed })).status,
    ).toBe(403);
    await setEvent();
    expect((await req(`${BASE}/rows/1/order`, staffToken, 'PUT', { task_ids: row1 })).status).toBe(
      409,
    );
  });

  it('bulk upload reads count and rejects a bad one', async () => {
    await setEvent({ starts: H });
    const tasks = Array.from({ length: 135 }, (_, i) => ({
      row_index: Math.floor(i / 15) + 1,
      title: `C-${i}`,
      required_count: i === 0 ? 4 : undefined,
    }));
    expect((await req(`${BASE}/tasks/bulk`, staffToken, 'POST', { tasks })).status).toBe(201);
    const list = (await (await req(`${BASE}/tasks`, staffToken)).json()).tasks;
    expect(list.find((t) => t.title === 'C-0').required_count).toBe(4);
    expect(list.find((t) => t.title === 'C-1').required_count).toBe(1);
    tasks[5].required_count = 99;
    const bad = await req(`${BASE}/tasks/bulk`, staffToken, 'POST', { tasks, replace: true });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/line 6: count/);
  });

  it('source=delve returns only Delve rows; source=web excludes them', async () => {
    await insertClaim('d1', 1, 't-1-0', 'pending');
    await db()
      .prepare(
        "INSERT INTO drop_inbox (id, rsn, boss, item, source, reviewed_status, created_at) VALUES ('w1','x','b','i','web','pending',datetime('now'))",
      )
      .run();
    const ids = async (s) =>
      (await (await req(`/clan/drop-inbox?source=${s}`, staffToken)).json()).items.map((i) => i.id);
    expect(await ids('delve')).toEqual(['d1']);
    expect(await ids('web')).toEqual(['w1']);
  });
});

describe('seasonal config event_type', () => {
  it('round-trips delve and ignores junk', async () => {
    await setEvent({ type: 'titan' });
    const put = await req('/clan/seasonal-event/config', staffToken, 'PUT', {
      event: {
        id: EV,
        name: 'Delve',
        status: 'active',
        starts_at: iso(-H),
        ends_at: iso(H),
        event_type: 'delve',
      },
    });
    expect(put.status).toBe(200);
    const got = await (await req('/clan/seasonal-event/config', staffToken)).json();
    expect(got.event.event_type).toBe('delve');
    await req('/clan/seasonal-event/config', staffToken, 'PUT', {
      event: { id: EV, status: 'active', event_type: 'bogus' },
    });
    expect(
      (await (await req('/clan/seasonal-event/config', staffToken)).json()).event.event_type,
    ).toBe('delve');
  });
});

describe('seasonal config save and the visibility cache', () => {
  it('a config save that changes who can see the event is visible on the next visibility read', async () => {
    await setEvent({ starts: H });
    const vis = async () =>
      (await (await req('/clan/seasonal-event/visibility')).json()).visibility_scope;
    expect(await vis()).toBe('member');
    const put = await req('/clan/seasonal-event/config', staffToken, 'PUT', {
      event: {
        id: EV,
        name: 'Delve',
        status: 'active',
        starts_at: iso(H),
        ends_at: iso(2 * H),
        event_type: 'delve',
        seasonal_visibility_scope: 'admiral',
      },
    });
    expect(put.status).toBe(200);
    expect(await vis()).toBe('admiral');
  });
});

describe('delve board size', () => {
  const putSize = (body) =>
    req('/clan/seasonal-event/config', staffToken, 'PUT', {
      event: {
        id: EV,
        name: 'Delve',
        status: 'active',
        starts_at: iso(H),
        ends_at: iso(2 * H),
        event_type: 'delve',
        ...body,
      },
    });

  it('a 4 x 6 board validates rows and columns against the new size and generates 24 tiles', async () => {
    await setEvent({ starts: H });
    expect((await putSize({ board_rows: 4, board_cols: 6 })).status).toBe(200);
    const got = await (await req(`${BASE}/tasks`, staffToken)).json();
    expect([got.rows, got.cols]).toEqual([4, 6]);
    const tasks = Array.from({ length: 24 }, (_, i) => ({
      row_index: Math.floor(i / 6) + 1,
      title: `S-${i}`,
    }));
    expect((await req(`${BASE}/tasks/bulk`, staffToken, 'POST', { tasks })).status).toBe(201);
    expect(
      (await req(`${BASE}/tasks`, staffToken, 'POST', { row_index: 5, title: 'too deep' })).status,
    ).toBe(400);
    expect(
      (await req(`${BASE}/tasks`, staffToken, 'POST', { row_index: 1, title: 'seventh' })).status,
    ).toBe(409);
    expect((await req(`${BASE}/boards/generate`, staffToken, 'POST', {})).status).toBe(200);
    expect(await getDelveBoard(db(), EV, 1)).toHaveLength(24);
  });

  it('out-of-range sizes are refused; changing size clears boards; locked after start', async () => {
    await setEvent({ starts: H });
    expect((await putSize({ board_rows: 2 })).status).toBe(400);
    expect((await putSize({ board_cols: 21 })).status).toBe(400);
    await seedTasks();
    await generateDelveBoards(db(), EV, [1]);
    expect((await putSize({ board_rows: 9, board_cols: 15 })).status).toBe(200);
    expect(await getDelveBoard(db(), EV, 1)).toHaveLength(135);
    expect((await putSize({ board_rows: 8, board_cols: 15 })).status).toBe(200);
    expect(await getDelveBoard(db(), EV, 1)).toHaveLength(0);
    await setEvent();
    const late = await req('/clan/seasonal-event/config', staffToken, 'PUT', {
      event: {
        id: EV,
        name: 'Delve',
        status: 'active',
        starts_at: iso(-H),
        ends_at: iso(H),
        event_type: 'delve',
        board_rows: 6,
      },
    });
    expect(late.status).toBe(409);
  });
});

describe('delve icons', () => {
  const mapping = [{ id: 1735, name: 'Shears', icon: 'Shears.png', examine: 'x', members: false }];
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

  it('item_id round-trips on tasks and bulk; item search is staff-only', async () => {
    await setEvent({ starts: H });
    const made = await (
      await req(`${BASE}/tasks`, staffToken, 'POST', {
        row_index: 1,
        title: 'Shear',
        item_id: 1735,
      })
    ).json();
    expect(made.item_id).toBe(1735);
    expect(
      (await req(`${BASE}/tasks`, staffToken, 'POST', { row_index: 1, title: 'Bad', item_id: 'x' }))
        .status,
    ).toBe(400);
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify(mapping)));
    const found = await (await req(`${BASE}/items?q=she`, staffToken)).json();
    expect(found.items).toEqual([{ id: 1735, name: 'Shears' }]);
    expect((await req(`${BASE}/items?q=she`, memberToken)).status).toBe(403);
    spy.mockRestore();
  });

  it('icon route fetches once, stores in R2, then serves from R2; unknown items 404', async () => {
    await db().prepare("DELETE FROM clan_app_config WHERE key = 'osrs_items.mapping.v1'").run();
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (u) =>
        String(u).includes('/mapping')
          ? new Response(JSON.stringify(mapping))
          : new Response(png, { headers: { 'Content-Type': 'image/png' } }),
      );
    const first = await req(`${BASE}/icon/1735`);
    expect(first.status).toBe(200);
    expect(first.headers.get('Content-Type')).toBe('image/png');
    expect(first.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(png);
    const imageCalls = () => spy.mock.calls.filter(([u]) => String(u).includes('/images/')).length;
    expect(imageCalls()).toBe(1);
    expect((await req(`${BASE}/icon/1735`)).status).toBe(200);
    expect(imageCalls()).toBe(1);
    expect((await req(`${BASE}/icon/999999`)).status).toBe(404);
    spy.mockRestore();
  });
});

describe('delve bulk tasks', () => {
  const pool = (n = 15) =>
    Array.from({ length: 9 * n }, (_, i) => ({
      row_index: Math.floor(i / n) + 1,
      title: `B-${i}`,
    }));
  const bulk = (body) => req(`${BASE}/tasks/bulk`, staffToken, 'POST', body);

  it('adds a full board in one call, then generate works', async () => {
    await setEvent({ starts: H });
    const res = await bulk({ tasks: pool() });
    expect(res.status).toBe(201);
    expect((await res.json()).tasks).toHaveLength(135);
    expect((await req(`${BASE}/boards/generate`, staffToken, 'POST', {})).status).toBe(200);
  });

  it('a bad line or an over-full row writes nothing', async () => {
    await setEvent({ starts: H });
    const bad = pool();
    bad[40] = { row_index: 3, title: ' ' };
    const r1 = await bulk({ tasks: bad });
    expect(r1.status).toBe(400);
    expect((await r1.json()).error).toMatch(/line 41/);
    await seedTasks();
    const r2 = await bulk({ tasks: [{ row_index: 2, title: 'extra' }] });
    expect(r2.status).toBe(400);
    expect((await r2.json()).error).toMatch(/row 2/);
    const { tasks } = await (await req(`${BASE}/tasks`, staffToken)).json();
    expect(tasks).toHaveLength(135);
  });

  it('replace swaps every task and drops old boards', async () => {
    await setEvent({ starts: H });
    await seedTasks();
    await generateDelveBoards(db(), EV, [1, 2]);
    const res = await bulk({ tasks: pool(), replace: true });
    expect(res.status).toBe(201);
    const { tasks } = await (await req(`${BASE}/tasks`, staffToken)).json();
    expect(tasks.every((t) => t.title.startsWith('B-'))).toBe(true);
    expect(await getDelveBoard(db(), EV, 1)).toHaveLength(0);
  });

  it('409 after start, for bulk and single create; member 403', async () => {
    expect((await bulk({ tasks: pool() })).status).toBe(409);
    expect(
      (await req(`${BASE}/tasks`, staffToken, 'POST', { row_index: 1, title: 'x' })).status,
    ).toBe(409);
    expect((await req(`${BASE}/tasks/bulk`, memberToken, 'POST', { tasks: pool() })).status).toBe(
      403,
    );
  });
});

describe('delve debug reset (staging only)', () => {
  const staging = () => ({ ...testEnv, ENVIRONMENT: 'staging' });
  const reset = (e = staging(), token = staffToken) =>
    worker.fetch(
      apiRequest(`${BASE}/debug/reset`, { token, method: 'POST' }),
      e,
      createExecutionContext(),
    );
  const count = async (sql) => (await db().prepare(sql).first()).n;

  it('clears boards, claims and tasks past the board, then Generate works at the new size', async () => {
    await seedTasks();
    await generateDelveBoards(db(), EV, [1, 2]);
    await insertClaim('c1', 1, 't-1-0', 'approved');
    await db().prepare('UPDATE seasonal_events SET board_rows = 8 WHERE id = ?').bind(EV).run();
    expect((await req(`${BASE}/boards/generate`, staffToken, 'POST', {})).status).toBe(400);

    const res = await reset();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, boards: 2, claims: 1, tasks: 15 });
    expect(await count('SELECT COUNT(*) AS n FROM delve_boards')).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM drop_inbox')).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM delve_tasks WHERE row_index > 8')).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM delve_tasks')).toBe(120);
    expect(
      (
        await worker.fetch(
          apiRequest(`${BASE}/boards/generate`, { token: staffToken, method: 'POST', body: {} }),
          staging(),
          createExecutionContext(),
        )
      ).status,
    ).toBe(200);
  });

  it('404 off staging, 403 for members, and the task list flags debug only on staging', async () => {
    expect((await reset({ ...testEnv, ENVIRONMENT: 'production' })).status).toBe(404);
    expect((await reset({ ...testEnv, ENVIRONMENT: undefined })).status).toBe(404);
    expect((await reset(staging(), memberToken)).status).toBe(403);
    const list = (e) =>
      worker
        .fetch(apiRequest(`${BASE}/tasks`, { token: staffToken }), e, createExecutionContext())
        .then((r) => r.json());
    expect((await list(staging())).debug).toBe(true);
    expect((await list({ ...testEnv, ENVIRONMENT: 'production' })).debug).toBeUndefined();
  });
});
