/**
 * Worker tests for the member Delve routes: board visibility per team and phase, tile claims and
 * the staff override.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';
import {
  generateDelveBoards,
  getDelveBoard,
  listDelveTasks,
  saveDelveTask,
  delveApproveBlock,
} from '../src/lib/delveStore.js';
import { saveDropInboxConfig } from '../src/lib/dropInboxConfig.js';
import { insertDropInbox } from '../src/lib/dropInbox.js';
import { checkSubmission } from '../src/lib/submissionCheck.js';
import { resolveRosterEventId, saveSeasonalTeams } from '../src/lib/seasonalTeams.js';

const A = '200000000000000001';
const B = '200000000000000002';
const C = '200000000000000003';
const db = () => env.EVENT_TRACK_DB;
const H = 3600e3;
let EV;
let testEnv;
let tokenA;
let tokenB;
let tokenC;

const iso = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();
const call = (req) => worker.fetch(req, testEnv, createExecutionContext());
const get = (path, token) => call(apiRequest(path, { token }));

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

function claim(
  token,
  taskId,
  { type = 'image/png', name = 'a.png', pet = false, forRsn = null, part = null, tz = null } = {},
) {
  const fd = new FormData();
  if (taskId) fd.set('task_id', taskId);
  if (part) fd.set('part', part);
  if (pet) fd.set('use_pet', '1');
  if (forRsn) fd.set('for_rsn', forRsn);
  if (tz != null) fd.set('tz_offset', String(tz));
  fd.set('screenshot', new File([new Uint8Array([137, 80, 78, 71, 1, 2, 3])], name, { type }));
  return call(
    new Request('https://api.example.com/clan/seasonal-event/delve/claims', {
      method: 'POST',
      headers: { Cookie: `auth_token=${token}` },
      body: fd,
    }),
  );
}

const tilesFor = (slot) => getDelveBoard(db(), EV, slot);
const rowTask = async (slot, r, c) =>
  (await tilesFor(slot)).find((x) => x.row_index === r && x.col_index === c).task_id;

beforeAll(async () => {
  testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
  await initTestTables(testEnv);
  EV = (await resolveRosterEventId(testEnv)).eventId;
  tokenA = (await seedAuthUser(testEnv, { discordId: A })).token;
  tokenB = (await seedAuthUser(testEnv, { discordId: B })).token;
  tokenC = (await seedAuthUser(testEnv, { discordId: C })).token;
});

beforeEach(async () => {
  for (const t of ['delve_tasks', 'delve_boards', 'drop_inbox', 'clan_members'])
    await db().prepare(`DELETE FROM ${t}`).run();
  const setRsn = (rsn, id) =>
    testEnv.AUTH_DB.prepare('UPDATE users SET rsn = ? WHERE discord_id = ?').bind(rsn, id).run();
  await setRsn('Alpha', A);
  await setRsn('Bravo', B);
  await setRsn(null, C);
  await saveSeasonalTeams(db(), EV, [
    { slot: 1, name: 'Team A', color: '#ff0000', members: ['Alpha'] },
    { slot: 2, name: 'Team B', color: '#0000ff', members: ['Bravo'] },
  ]);
  for (let r = 1; r <= 9; r++) {
    for (let i = 0; i < 15; i++) {
      await saveDelveTask(db(), EV, {
        id: `t-${r}-${i}`,
        row_index: r,
        title: `SECRET-${r}-${i}`,
        description: `desc ${r}-${i}`,
        proof_hint: `hint ${r}-${i}`,
      });
    }
  }
  await generateDelveBoards(db(), EV, [1, 2]);
  await setEvent();
});

describe('delve board', () => {
  it('401 when signed out, 404 when not a delve event', async () => {
    expect((await get('/clan/seasonal-event/delve/board')).status).toBe(401);
    await setEvent({ type: null });
    const res = await get('/clan/seasonal-event/delve/board', tokenA);
    expect(res.status).toBe(404);
  });

  it('never gives a locked tile a task and leaks no locked title', async () => {
    const text = await (await get('/clan/seasonal-event/delve/board', tokenA)).text();
    const body = JSON.parse(text);
    expect(body.state).toBe('live');
    expect(body.tiles).toHaveLength(135);
    const open = body.tiles.filter((t) => t.state === 'open');
    expect(open).toHaveLength(15);
    for (const t of body.tiles.filter((x) => x.state === 'locked')) {
      expect(Object.keys(t).sort()).toEqual(['col', 'row', 'state']);
    }
    for (const t of open) expect(t.task.title).toMatch(/^SECRET-1-/);
    const titles = text.match(/SECRET-\d+-\d+/g) || [];
    expect(titles).toHaveLength(15);
    expect(titles.every((s) => s.startsWith('SECRET-1-'))).toBe(true);
  });

  it("team A's board never includes team B tiles", async () => {
    const a = await tilesFor(1);
    const body = await (await get('/clan/seasonal-event/delve/board', tokenA)).json();
    expect(body.team.slot).toBe(1);
    expect(JSON.stringify(body)).not.toContain('Team B');
    for (const t of body.tiles.filter((x) => x.task)) {
      expect(t.task.id).toBe(a.find((x) => x.row_index === t.row && x.col_index === t.col).task_id);
    }
    // Team B's view is positioned by its own shuffle.
    const bBody = await (await get('/clan/seasonal-event/delve/board', tokenB)).json();
    expect(bBody.team.slot).toBe(2);
  });

  it('before starts_at -> not_started with no tiles or titles', async () => {
    await setEvent({ starts: H, ends: 2 * H });
    const res = await get('/clan/seasonal-event/delve/board', tokenA);
    const text = await res.text();
    const body = JSON.parse(text);
    expect(body.state).toBe('not_started');
    expect(body.starts_at).toBeTruthy();
    expect(body.tiles).toBeUndefined();
    expect(text).not.toContain('SECRET');
  });

  it('no RSN -> no_team; empty board -> not_ready; ended -> no tiles', async () => {
    const none = await (await get('/clan/seasonal-event/delve/board', tokenC)).json();
    expect(none.state).toBe('no_team');
    expect(none.tiles).toBeUndefined();
    await db().prepare('DELETE FROM delve_boards WHERE team_slot = 1').run();
    const nr = await (await get('/clan/seasonal-event/delve/board', tokenA)).json();
    expect(nr.state).toBe('not_ready');
    expect(nr.tiles).toBeUndefined();
    await setEvent({ starts: -3 * H, ends: -H });
    const ended = await (await get('/clan/seasonal-event/delve/board', tokenA)).json();
    expect(ended).toEqual({ state: 'ended' });
  });
});

describe('delve teams', () => {
  const TEAMS = '/clan/seasonal-event/delve/teams';

  it('lists every team with its players, without the roster key or any progress', async () => {
    await setEvent({ starts: H });
    const res = await get(TEAMS, tokenC);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      teams: [
        { slot: 1, name: 'Team A', color: '#ff0000', members: ['Alpha'] },
        { slot: 2, name: 'Team B', color: '#0000ff', members: ['Bravo'] },
      ],
      your_slot: null,
    });
  });

  it("names the viewer's own team", async () => {
    await setEvent({ starts: H });
    expect((await (await get(TEAMS, tokenB)).json()).your_slot).toBe(2);
  });

  it('401 when signed out', async () => {
    await setEvent();
    expect((await get(TEAMS)).status).toBe(401);
  });
});

describe('delve claims', () => {
  it('claims for a teammate under their RSN, and refuses anyone off the team', async () => {
    await saveSeasonalTeams(db(), EV, [
      { slot: 1, name: 'Team A', color: '#ff0000', members: ['Alpha', 'Lynx Titan'] },
      { slot: 2, name: 'Team B', color: '#0000ff', members: ['Bravo'] },
    ]);
    const id = await rowTask(1, 1, 0);
    expect((await claim(tokenA, id, { forRsn: 'Bravo' })).status).toBe(400);
    const res = await claim(tokenA, id, { forRsn: 'lynx_titan' });
    expect(res.status).toBe(201);
    const row = await db()
      .prepare('SELECT rsn, submitted_by_discord_id FROM drop_inbox WHERE delve_task_id = ?')
      .bind(id)
      .first();
    expect(row).toEqual({ rsn: 'Lynx Titan', submitted_by_discord_id: A });
  });

  it('happy path -> 201 and tile reads pending; duplicate -> 409', async () => {
    const id = await rowTask(1, 1, 0);
    const res = await claim(tokenA, id);
    expect(res.status).toBe(201);
    expect((await res.json()).id).toBeTruthy();
    const row = await db()
      .prepare('SELECT * FROM drop_inbox WHERE delve_task_id = ?')
      .bind(id)
      .first();
    expect(row).toMatchObject({
      source: 'web',
      event_id: EV,
      team_slot: 1,
      boss: 'Delve row 1',
      rsn: 'Alpha',
      submitted_by_discord_id: A,
    });
    const body = await (await get('/clan/seasonal-event/delve/board', tokenA)).json();
    const tile = body.tiles.find((t) => t.row === 1 && t.col === 0);
    expect(tile.state).toBe('pending');
    expect((await claim(tokenA, id)).status).toBe(409);
  });

  it('a 2-count tile takes two claims (any teammate), shows progress, then refuses a third', async () => {
    const id = await rowTask(1, 1, 0);
    await db().prepare('UPDATE delve_tasks SET required_count = 2 WHERE id = ?').bind(id).run();
    expect((await claim(tokenA, id)).status).toBe(201);
    const mid = (await (await get('/clan/seasonal-event/delve/board', tokenA)).json()).tiles.find(
      (t) => t.row === 1 && t.col === 0,
    );
    expect(mid.state).toBe('open');
    expect(mid.progress).toEqual({ approved: 0, pending: 1, required: 2, pet: null });
    expect(mid.task.required_count).toBe(2);
    expect((await claim(tokenA, id)).status).toBe(201);
    const third = await claim(tokenA, id);
    expect(third.status).toBe(409);
    expect((await third.json()).error).toBe('Tile is waiting on review');
  });

  it('a pet claim uses up the row: board lists the row, a second pet there is 409, other rows unaffected', async () => {
    const first = await rowTask(1, 1, 0);
    await db().prepare('UPDATE delve_tasks SET required_count = 3 WHERE id = ?').bind(first).run();
    expect((await claim(tokenA, first, { pet: true })).status).toBe(201);
    const row = await db()
      .prepare('SELECT item, delve_pet FROM drop_inbox WHERE delve_task_id = ?')
      .bind(first)
      .first();
    expect(row.delve_pet).toBe(1);
    expect(row.item).toMatch(/\(pet\)$/);
    const body = await (await get('/clan/seasonal-event/delve/board', tokenA)).json();
    expect(body.pet_rows_used).toEqual([1]);
    const tile = body.tiles.find((t) => t.task?.id === first);
    expect(tile.state).toBe('pending');
    expect(tile.progress.pet).toBe('pending');
    const again = await claim(tokenA, await rowTask(1, 1, 1), { pet: true });
    expect(again.status).toBe(409);
    expect((await again.json()).error).toBe('Pet already used in this row');
    expect((await claim(tokenA, await rowTask(1, 1, 1))).status).toBe(201);
    expect((await claim(tokenB, await rowTask(2, 1, 0), { pet: true })).status).toBe(201);
  });

  it('member board names the item only on opened tiles', async () => {
    await db().prepare('UPDATE delve_tasks SET item_id = 1735').run();
    const body = await (await get('/clan/seasonal-event/delve/board', tokenA)).json();
    const open = body.tiles.find((t) => t.row === 1);
    expect(open.task.item_id).toBe(1735);
    expect(body.tiles.filter((t) => t.state === 'locked').every((t) => !('task' in t))).toBe(true);
    expect(JSON.stringify(body.tiles.filter((t) => t.state === 'locked'))).not.toContain('1735');
  });

  it('claim on a locked tile is 409; a task not on the team board is 404', async () => {
    expect((await claim(tokenA, await rowTask(1, 5, 3))).status).toBe(409);
    expect((await claim(tokenA, 'not-a-task')).status).toBe(404);
  });

  it('403 before starts_at and at/after ends_at; 403 with no team; 401 signed out', async () => {
    const id = await rowTask(1, 1, 0);
    await setEvent({ starts: H, ends: 2 * H });
    expect((await claim(tokenA, id)).status).toBe(403);
    await setEvent({ starts: -2 * H, ends: -1 });
    expect((await claim(tokenA, id)).status).toBe(403);
    await setEvent();
    expect((await claim(tokenC, id)).status).toBe(403);
    expect((await claim('bad', id)).status).toBe(401);
  });

  it('no bucket -> 503 and no inbox row', async () => {
    const saved = testEnv.SUBMISSIONS_BUCKET;
    testEnv.SUBMISSIONS_BUCKET = undefined;
    try {
      const res = await claim(tokenA, await rowTask(1, 1, 0));
      expect(res.status).toBe(503);
      expect((await res.json()).error).toBe('Screenshot upload failed, try again');
    } finally {
      testEnv.SUBMISSIONS_BUCKET = saved;
    }
    expect((await db().prepare('SELECT COUNT(*) n FROM drop_inbox').first()).n).toBe(0);
  });

  it('caps the note at 500 chars and uses an unguessable key', async () => {
    const id = await rowTask(1, 1, 0);
    const fd = new FormData();
    fd.set('task_id', id);
    fd.set('note', 'x'.repeat(900));
    fd.set(
      'screenshot',
      new File([new Uint8Array([137, 80, 78, 71])], 'a.png', { type: 'image/png' }),
    );
    const res = await call(
      new Request('https://api.example.com/clan/seasonal-event/delve/claims', {
        method: 'POST',
        headers: { Cookie: `auth_token=${tokenA}` },
        body: fd,
      }),
    );
    expect(res.status).toBe(201);
    const row = await db()
      .prepare('SELECT notes, data_json FROM drop_inbox WHERE delve_task_id = ?')
      .bind(id)
      .first();
    expect(row.notes).toHaveLength(500);
    expect(JSON.parse(row.data_json).screenshot_key).toMatch(
      /\/\d+-[0-9a-f]{8}-[0-9a-f-]{27}-a\.png$/,
    );
  });

  it('non-image screenshot is 400', async () => {
    const res = await claim(tokenA, await rowTask(1, 1, 0), { type: 'text/plain', name: 'a.txt' });
    expect(res.status).toBe(400);
  });
});

describe('staff view of a team board', () => {
  it("Delve staff get any team's member board with ?team=; others are refused", async () => {
    const staff = (
      await seedAuthUser(testEnv, { discordId: A, permissions: ['is_seasonal_team_member'] })
    ).token;
    const mine = await (await get('/clan/seasonal-event/delve/board', tokenB)).json();
    const seen = await (await get('/clan/seasonal-event/delve/board?team=2', staff)).json();
    expect(seen.team.slot).toBe(2);
    expect(seen.tiles).toEqual(mine.tiles);
    expect(seen.pet_rows_used).toEqual(mine.pet_rows_used);
    expect((await get('/clan/seasonal-event/delve/board?team=1', tokenB)).status).toBe(403);
    expect((await get('/clan/seasonal-event/delve/board?team=99', staff)).status).toBe(404);
  });
});

describe('staff override is gone', () => {
  it('the route 404s and the board no longer offers it', async () => {
    const staff = (
      await seedAuthUser(testEnv, { discordId: A, permissions: ['is_seasonal_team_member'] })
    ).token;
    const res = await call(
      apiRequest('/clan/seasonal-event/delve/staff-override/complete', {
        token: staff,
        method: 'POST',
        body: { task_id: await rowTask(1, 1, 0) },
      }),
    );
    expect(res.status).toBe(404);
    const board = await (await get('/clan/seasonal-event/delve/board', staff)).json();
    expect(board.staff_override).toBeUndefined();
  });
});

describe('tiles with named pieces', () => {
  const VOID = [
    { name: "Skull of Vet'ion", count: 1 },
    { name: 'Fangs of Venenatis', count: 1 },
    { name: 'Claws of Callisto', count: 1 },
  ];
  const setParts = async (taskId, parts) => {
    const t = (await listDelveTasks(db(), EV)).find((x) => x.id === taskId);
    return saveDelveTask(db(), EV, { ...t, parts });
  };

  it('saving pieces sets the required count to their total; leaving them out keeps them', async () => {
    const id = await rowTask(1, 1, 0);
    await setParts(id, [...VOID, { name: 'Zombie axe', count: 2 }]);
    let t = (await listDelveTasks(db(), EV)).find((x) => x.id === id);
    expect(t.required_count).toBe(5);
    expect(t.parts).toEqual([...VOID, { name: 'Zombie axe', count: 2 }]);
    await saveDelveTask(db(), EV, { id, row_index: 1, title: 'Renamed' });
    t = (await listDelveTasks(db(), EV)).find((x) => x.id === id);
    expect(t.parts).toHaveLength(4);
    expect(t.required_count).toBe(5);
    await setParts(id, []);
    t = (await listDelveTasks(db(), EV)).find((x) => x.id === id);
    expect(t.parts).toBeNull();
  });

  it('either alternative finishes a tile with options; the shorter one sets its count', async () => {
    const id = await rowTask(1, 1, 0);
    const zealot = ['Helm', 'Top', 'Bottom', 'Boots'].map((name) => ({
      name,
      count: 1,
      option: 0,
    }));
    await setParts(id, [...zealot, { name: 'Amulet', count: 25, option: 1 }]);
    const t = (await listDelveTasks(db(), EV)).find((x) => x.id === id);
    expect(t.required_count).toBe(4);
    expect(t.parts[4]).toEqual({ name: 'Amulet', count: 25, option: 1 });
    // One alternative only: the option numbers are dropped.
    await setParts(id, zealot);
    expect((await listDelveTasks(db(), EV)).find((x) => x.id === id).parts[0]).toEqual({
      name: 'Helm',
      count: 1,
    });
    await setParts(id, [...zealot, { name: 'Amulet', count: 25, option: 1 }]);

    const ids = [];
    for (const part of ['Amulet', 'Helm', 'Top', 'Bottom', 'Boots'])
      ids.push((await (await claim(tokenA, id, { part })).json()).id);
    await db()
      .prepare(
        `UPDATE drop_inbox SET reviewed_status = 'approved' WHERE id IN (${ids.map(() => '?').join(',')})`,
      )
      .bind(...ids)
      .run();
    const body = await (await get('/clan/seasonal-event/delve/board', tokenA)).json();
    const tile = body.tiles.find((x) => x.task?.id === id);
    expect(tile.state).toBe('completed');
    expect(tile.progress).toMatchObject({ approved: 4, required: 4 });
  });

  it('refuses duplicate or blank piece names', async () => {
    const id = await rowTask(1, 1, 0);
    await expect(setParts(id, [VOID[0], { ...VOID[0] }])).rejects.toThrow(/twice/);
    await expect(setParts(id, [{ name: ' ', count: 1 }])).rejects.toThrow(/name/);
  });

  it('a claim must name a piece, and a piece already sent is refused until it is rejected', async () => {
    const id = await rowTask(1, 1, 0);
    await setParts(id, VOID);
    expect((await claim(tokenA, id)).status).toBe(400);
    expect((await claim(tokenA, id, { part: 'Dragon scimitar' })).status).toBe(400);
    const first = await claim(tokenA, id, { part: "Skull of Vet'ion" });
    expect(first.status).toBe(201);
    const dupe = await claim(tokenA, id, { part: "Skull of Vet'ion" });
    expect(dupe.status).toBe(409);
    expect((await dupe.json()).error).toMatch(/Skull of Vet'ion/);
    expect((await claim(tokenA, id, { part: 'Fangs of Venenatis' })).status).toBe(201);

    await db()
      .prepare("UPDATE drop_inbox SET reviewed_status = 'rejected' WHERE id = ?")
      .bind((await first.json()).id)
      .run();
    expect((await claim(tokenA, id, { part: "Skull of Vet'ion" })).status).toBe(201);
  });

  it('a piece with a count of two takes two claims, not three', async () => {
    const id = await rowTask(1, 1, 0);
    await setParts(id, [
      { name: 'Zombie axe', count: 2 },
      { name: 'Zombie helmet', count: 1 },
    ]);
    expect((await claim(tokenA, id, { part: 'Zombie axe' })).status).toBe(201);
    expect((await claim(tokenA, id, { part: 'Zombie axe' })).status).toBe(201);
    expect((await claim(tokenA, id, { part: 'Zombie axe' })).status).toBe(409);
  });

  it('the piece is stored on the claim, shown on the board, and a full piece cannot be approved twice', async () => {
    const id = await rowTask(1, 1, 0);
    await setParts(id, VOID);
    const a = (await (await claim(tokenA, id, { part: "Skull of Vet'ion" })).json()).id;
    // Two at the same instant can both pass the claim check; the approve guard catches the second.
    const b = await insertDropInbox(db(), {
      rsn: 'Alpha',
      event_id: EV,
      team_slot: 1,
      delve_task_id: id,
      delve_part: "Skull of Vet'ion",
      source: 'web',
    });
    await db()
      .prepare("UPDATE drop_inbox SET reviewed_status = 'approved' WHERE id = ?")
      .bind(a)
      .run();
    expect(await delveApproveBlock(db(), b)).toMatch(/already approved/);

    const body = await (await get('/clan/seasonal-event/delve/board', tokenA)).json();
    const tile = body.tiles.find((t) => t.task?.id === id);
    expect(tile.task.parts).toEqual(VOID);
    expect(body.submissions.find((x) => x.id === a).part).toBe("Skull of Vet'ion");
  });

  it('tells the AI check which piece the screenshot should show', async () => {
    const id = await rowTask(1, 1, 0);
    await setParts(id, VOID);
    const cid = (await (await claim(tokenA, id, { part: 'Fangs of Venenatis' })).json()).id;
    const calls = [];
    const client = {
      beta: {
        messages: {
          create: async (a) => (
            calls.push(a),
            {
              stop_reason: 'end_turn',
              model: 'claude-opus-5-5',
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    verdict: 'unsure',
                    reason: 'r',
                    seen: 's',
                    keyword_seen: false,
                    item: 'Abyssal whip',
                    shot_time: '',
                  }),
                },
              ],
            }
          ),
        },
      },
    };
    await checkSubmission({ ...testEnv, ANTHROPIC_API_KEY: 'test-key' }, cid, {
      client,
    });
    expect(calls[0].messages[0].content[1].text).toContain('Piece: Fangs of Venenatis');
  });

  it('a pet claim needs no piece', async () => {
    const id = await rowTask(1, 1, 0);
    await setParts(id, VOID);
    expect((await claim(tokenA, id, { pet: true })).status).toBe(201);
  });
});

describe('team submissions on the board', () => {
  it("lists the team's claims newest first, rejected ones with their note, never another team's", async () => {
    const t1 = await rowTask(1, 1, 0);
    const t2 = await rowTask(1, 1, 1);
    expect((await claim(tokenA, t1)).status).toBe(201);
    expect((await claim(tokenA, t2)).status).toBe(201);
    expect((await claim(tokenB, await rowTask(2, 1, 0))).status).toBe(201);
    await db()
      .prepare(
        "UPDATE drop_inbox SET reviewed_status = 'approved', review_note = 'staff only', created_at = '2026-01-01T00:00:00Z' WHERE delve_task_id = ?",
      )
      .bind(t1)
      .run();
    const rejected = await rowTask(1, 1, 2);
    expect((await claim(tokenA, rejected)).status).toBe(201);
    await db()
      .prepare(
        "UPDATE drop_inbox SET reviewed_status = 'rejected', review_note = 'No drop message in the shot', reviewed_at = '2026-01-02T00:00:00Z', created_at = '2025-12-31T00:00:00Z' WHERE delve_task_id = ?",
      )
      .bind(rejected)
      .run();

    const body = await (await get('/clan/seasonal-event/delve/board', tokenA)).json();
    expect(body.submissions.map((x) => [x.task_id, x.status, x.rsn])).toEqual([
      [t2, 'pending', 'Alpha'],
      [t1, 'approved', 'Alpha'],
      [rejected, 'rejected', 'Alpha'],
    ]);
    expect(body.submissions[2]).toMatchObject({
      review_note: 'No drop message in the shot',
      reviewed_at: '2026-01-02T00:00:00Z',
    });
    // A note on a claim that wasn't rejected is staff's own; members never see it.
    expect(body.submissions[1].review_note).toBeNull();
    expect(body.submissions[0]).toMatchObject({ row: 1, pet: false });
    expect(body.submissions[0].title).toBeTruthy();
    expect(body.submissions[0].image_url).toMatch(/\/media\//);
    expect(body.team.members).toEqual(['Alpha']);
  });
});

describe('auto-approve after the AI check', () => {
  const reply = (obj) => ({
    stop_reason: 'end_turn',
    model: 'claude-opus-5-5',
    content: [{ type: 'text', text: JSON.stringify(obj) }],
  });
  const stub = (obj) => {
    const calls = [];
    return { calls, beta: { messages: { create: async (a) => (calls.push(a), reply(obj)) } } };
  };
  const valid = {
    verdict: 'likely_valid',
    reason: 'Item shown.',
    seen: 'item, Alpha',
    keyword_seen: true,
    item: 'Abyssal whip',
    shot_time: '',
  };
  const keyed = () => ({ ...testEnv, ANTHROPIC_API_KEY: 'test-key' });
  const rowOf = (id) => db().prepare('SELECT * FROM drop_inbox WHERE id = ?').bind(id).first();
  async function claimRow1({ pet = false } = {}) {
    const res = await claim(tokenA, await rowTask(1, 1, 0), { pet });
    expect(res.status).toBe(201);
    return (await res.json()).id;
  }

  it('approves as Claude (auto) when the switch, the tile, the verdict and the passphrase all agree', async () => {
    await saveDropInboxConfig(db(), { passphrase: 'Forge-Moki-42', auto_approve: true });
    const id = await claimRow1();
    const client = stub(valid);
    await checkSubmission(keyed(), id, { client });
    expect(client.calls[0].messages[0].content[1].text).toContain('Passphrase: Forge-Moki-42');
    expect(await rowOf(id)).toMatchObject({
      reviewed_status: 'approved',
      reviewed_by: 'Claude (auto)',
      ai_keyword_seen: 1,
    });
  });

  it('marks a screenshot dated before the tile opened invalid and never auto-approves it', async () => {
    await saveDropInboxConfig(db(), { passphrase: 'Forge-Moki-42', auto_approve: true });
    const res = await claim(tokenA, await rowTask(1, 1, 0), { tz: 0 });
    const { id } = await res.json();
    const opened = (await rowOf(id)).tile_opened_at;
    expect(opened).toBeTruthy();
    expect((await rowOf(id)).client_tz_offset).toBe(0);
    // Two hours before the event (and so the row 1 tile) opened, on a UTC clock.
    const d = new Date(Date.parse(opened) - 2 * H);
    const shot = `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()} ${d.getUTCHours()}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
    await checkSubmission(keyed(), id, { client: stub({ ...valid, shot_time: shot }) });
    expect(await rowOf(id)).toMatchObject({
      reviewed_status: 'pending',
      ai_verdict: 'likely_invalid',
      ai_shot_time: shot,
      shot_at: new Date(Math.floor(d.getTime() / 60e3) * 60e3).toISOString(),
    });
  });

  it('leaves the claim pending when any condition fails', async () => {
    const cases = [
      ['switch off', { auto_approve: false }, valid, {}],
      ['no passphrase seen', {}, { ...valid, keyword_seen: false }, {}],
      ['not likely valid', {}, { ...valid, verdict: 'unsure' }, {}],
      ['tile switched off', {}, valid, { tileOff: true }],
      ['pet claim', {}, valid, { pet: true }],
      ['no passphrase set', { passphrase: '' }, valid, {}],
    ];
    for (const [name, cfg, answer, opts] of cases) {
      await db().prepare('DELETE FROM drop_inbox').run();
      await saveDropInboxConfig(db(), { passphrase: 'Forge-Moki-42', auto_approve: true, ...cfg });
      const taskId = await rowTask(1, 1, 0);
      await saveDelveTask(db(), EV, {
        id: taskId,
        row_index: 1,
        title: 'T',
        auto_approve: !opts.tileOff,
      });
      const id = await claimRow1({ pet: opts.pet });
      await checkSubmission(keyed(), id, { client: stub(answer) });
      expect((await rowOf(id)).reviewed_status, name).toBe('pending');
    }
  });
});

describe('task auto_approve setting', () => {
  it('defaults on, can be turned off, and an edit without it keeps the current value', async () => {
    const find = async () => (await listDelveTasks(db(), EV)).find((t) => t.id === 't-1-0');
    expect((await find()).auto_approve).toBe(1);
    await saveDelveTask(db(), EV, { id: 't-1-0', row_index: 1, title: 'T', auto_approve: false });
    expect((await find()).auto_approve).toBe(0);
    await saveDelveTask(db(), EV, { id: 't-1-0', row_index: 1, title: 'T2' });
    expect((await find()).auto_approve).toBe(0);
  });
});
