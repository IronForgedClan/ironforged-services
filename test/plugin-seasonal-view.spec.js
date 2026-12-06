/**
 * Worker tests for GET /plugins/seasonal/view, the plugin's team board card.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { initTestTables } from './helpers.js';
import { generateDelveBoards, getDelveBoard, saveDelveTask } from '../src/lib/delveStore.js';
import { insertDropInbox } from '../src/lib/dropInbox.js';
import { resolveRosterEventId, saveSeasonalTeams } from '../src/lib/seasonalTeams.js';

const db = () => env.EVENT_TRACK_DB;
const H = 3600e3;
let EV;
let testEnv;

const iso = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();
const call = (req) => worker.fetch(req, testEnv, createExecutionContext());
const view = (q, host = 'api.ironforged.dev') =>
  call(new Request(`https://${host}/plugins/seasonal/view${q}`));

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

beforeAll(async () => {
  testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
  await initTestTables(testEnv);
  EV = (await resolveRosterEventId(testEnv)).eventId;
});

beforeEach(async () => {
  for (const t of ['delve_tasks', 'delve_boards', 'drop_inbox'])
    await db().prepare(`DELETE FROM ${t}`).run();
  await saveSeasonalTeams(db(), EV, [
    { slot: 1, name: 'Team A', color: '#ff0000', members: ['Alpha', 'Two Word'] },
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

describe('GET /plugins/seasonal/view', () => {
  it('returns the team board as pieces and never leaks a locked title', async () => {
    const res = await view('?rsn=Alpha');
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text);
    expect(body.ok).toBe(true);
    expect(body.event).toMatchObject({ id: EV, status: 'live' });
    expect(body.team).toMatchObject({ slot: 1, name: 'Team A', color: '#ff0000' });
    expect(body.summary).toEqual([{ label: 'Tiles', value: '0 / 135' }]);
    expect(body.web_url).toBe('https://ironforged.dev/seasonal-event');
    expect(body.pieces.map((p) => p.type)).toEqual(['header', 'grid']);
    expect(body.pieces[0]).toMatchObject({
      swatch: '#ff0000',
      title: 'Team A',
      right: '0 / 135 tiles',
    });
    const grid = body.pieces[1];
    expect(grid).toMatchObject({ rows: 9, cols: 15, cell_size: 44, gap: 4 });
    expect(grid.styles.completed).toEqual({
      border: '#10b981ff',
      fill: '#10b9814d',
      mark: '✓',
      text: '#ffffffff',
    });
    expect(grid.styles.locked).toMatchObject({ border: '#3a2a24ff', fill: '#00000066' });
    expect(grid.cells.filter((c) => c.state === 'open')).toHaveLength(15);
    for (let i = 0; i < 15; i++) expect(text).not.toContain(`SECRET-2-${i}`);
    const open = grid.cells.find((c) => c.state === 'open');
    expect(open.detail).toMatchObject({
      title: expect.stringMatching(/^SECRET-1-/),
      body: expect.any(String),
      hint: expect.any(String),
    });
    const locked = grid.cells.find((c) => c.state === 'locked');
    expect(Object.keys(locked).sort()).toEqual(['col', 'row', 'state']);
  });

  it('matches the name loosely', async () => {
    const body = await (await view('?rsn=two_WORD')).json();
    expect(body.team).toMatchObject({ slot: 1 });
    expect(body.pieces).toHaveLength(2);
  });

  it('not on a roster: team null with the message', async () => {
    const body = await (await view('?rsn=Nobody')).json();
    expect(body.team).toBeNull();
    expect(body.pieces).toEqual([]);
    expect(body.message).toBe("You're not on a team for this event.");
    expect((await (await view('')).json()).team).toBeNull();
  });

  it('admiral-locked or no event gives event null', async () => {
    await db().prepare("UPDATE seasonal_events SET seasonal_visibility_scope = 'admiral'").run();
    let body = await (await view('?rsn=Alpha')).json();
    expect(body).toMatchObject({ ok: true, event: null, team: null, pieces: [], summary: [] });
    await db().prepare('DELETE FROM seasonal_events').run();
    body = await (await view('?rsn=Alpha')).json();
    expect(body).toMatchObject({ ok: true, event: null, pieces: [] });
  });

  it('non-delve event gives the card with no pieces', async () => {
    await setEvent({ type: 'titan' });
    const body = await (await view('?rsn=Alpha')).json();
    expect(body.event).toMatchObject({ id: EV, status: 'live' });
    expect(body.team).toMatchObject({ slot: 1 });
    expect(body.pieces).toEqual([]);
    expect(body.summary).toEqual([]);
  });

  it('not started, ended and not ready use the website lines', async () => {
    await setEvent({ starts: H, ends: 2 * H });
    let body = await (await view('?rsn=Alpha')).json();
    expect(body.event.status).toBe('upcoming');
    expect(body.message).toBe("The event hasn't started yet.");
    expect(body.pieces).toEqual([]);

    await setEvent();
    await db().prepare("UPDATE seasonal_events SET status = 'draft'").run();
    body = await (await view('?rsn=Alpha')).json();
    expect(body.event.status).toBe('upcoming');

    await setEvent({ starts: -3 * H, ends: -H });
    body = await (await view('?rsn=Alpha')).json();
    expect(body.event.status).toBe('ended');
    expect(body.message).toBe('The event has ended.');

    await setEvent();
    await db().prepare('DELETE FROM delve_boards').run();
    body = await (await view('?rsn=Alpha')).json();
    expect(body.team).toMatchObject({ slot: 1 });
    expect(body.message).toBe("Your team's board isn't ready yet.");
    expect(body.pieces).toEqual([]);
  });

  it('multi-count open tile labels approved/required', async () => {
    const tile = (await getDelveBoard(db(), EV, 1)).find(
      (x) => x.row_index === 1 && x.col_index === 0,
    );
    await db()
      .prepare('UPDATE delve_tasks SET required_count = 3 WHERE id = ?')
      .bind(tile.task_id)
      .run();
    const id = await insertDropInbox(db(), {
      rsn: 'a',
      boss: 'b',
      item: 'i',
      event_id: EV,
      team_slot: 1,
      delve_task_id: tile.task_id,
    });
    await db()
      .prepare("UPDATE drop_inbox SET reviewed_status = 'approved' WHERE id = ?")
      .bind(id)
      .run();
    const body = await (await view('?rsn=Alpha')).json();
    const cell = body.pieces[1].cells.find((c) => c.row === 1 && c.col === 0);
    expect(cell.state).toBe('open');
    expect(cell.label).toBe('1/3');
  });

  it('dev-api host links to the preview site', async () => {
    const body = await (await view('?rsn=Alpha', 'dev-api.ironforged.dev')).json();
    expect(body.web_url).toBe('https://dev.ironforged.dev/seasonal-event');
  });
});
