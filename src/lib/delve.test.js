/**
 * Unit tests for lib/delve.js: tile unlock rules, the row shuffle, the event window and custom
 * board sizes.
 */
import { describe, expect, it } from 'vitest';

import {
  boardDims,
  computeUnlocked,
  countClaim,
  isDelveEnded,
  isDelveLive,
  shuffle,
  taskProgress,
  tileKey,
  tileTimeline,
} from './delve.js';

describe('computeUnlocked', () => {
  it('row 1 is always open', () => expect(computeUnlocked(new Set()).size).toBe(15));
  it('completing (2,0) opens (2,14) and (2,1) via wrap', () => {
    const u = computeUnlocked(new Set([tileKey(1, 0), tileKey(2, 0)]));
    expect(u.has(tileKey(2, 14))).toBe(true);
    expect(u.has(tileKey(2, 1))).toBe(true);
  });
  it('tile below opens only when the whole column above is complete', () => {
    const done = new Set([
      tileKey(1, 5),
      tileKey(1, 4),
      tileKey(2, 4),
      tileKey(3, 4),
      tileKey(3, 5),
    ]);
    expect(computeUnlocked(done).has(tileKey(4, 5))).toBe(false);
    done.add(tileKey(2, 5));
    expect(computeUnlocked(done).has(tileKey(4, 5))).toBe(true);
  });
  it('no top/bottom wrap', () =>
    expect(computeUnlocked(new Set([tileKey(1, 0)])).has(tileKey(9, 0))).toBe(false));
  it('removing a completion re-locks what depended on it', () => {
    expect(computeUnlocked(new Set([tileKey(1, 3)])).has(tileKey(2, 3))).toBe(true);
    expect(computeUnlocked(new Set()).has(tileKey(2, 3))).toBe(false);
  });
  it('includes completed tiles', () => {
    expect(computeUnlocked(new Set([tileKey(5, 7)])).has(tileKey(5, 7))).toBe(true);
  });
});

describe('shuffle', () => {
  it('is a permutation', () => expect(shuffle(['a', 'b', 'c']).sort()).toEqual(['a', 'b', 'c']));
  it('uses the injected randomInt', () => {
    expect(shuffle(['a', 'b', 'c'], () => 0)).toEqual(['b', 'c', 'a']);
  });
});

describe('event window', () => {
  const event = { starts_at: '2026-11-01T00:00:00Z', ends_at: '2026-12-01T00:00:00Z' };
  it('ended at exactly ends_at', () =>
    expect(isDelveEnded(event, Date.parse(event.ends_at))).toBe(true));
  it('live at starts_at, not at ends_at', () => {
    expect(isDelveLive(event, Date.parse(event.starts_at))).toBe(true);
    expect(isDelveLive(event, Date.parse(event.ends_at))).toBe(false);
  });
});

describe('custom board size', () => {
  it('row 1 has cols tiles and the wrap uses the board width', () => {
    const dims = { rows: 4, cols: 6 };
    expect(computeUnlocked(new Set(), dims).size).toBe(6);
    const u = computeUnlocked(new Set([tileKey(1, 5), tileKey(2, 5)]), dims);
    expect(u.has(tileKey(2, 0))).toBe(true);
    expect(u.has(tileKey(5, 5))).toBe(false);
  });

  it('boardDims reads the size from the cells, defaulting to 9 x 15', () => {
    expect(
      boardDims([
        { row_index: 4, col_index: 5 },
        { row_index: 1, col_index: 0 },
      ]),
    ).toEqual({ rows: 4, cols: 6 });
    expect(boardDims([])).toEqual({ rows: 9, cols: 15 });
  });
});

describe('tileTimeline', () => {
  // 2 rows x 3 cols; row 2 opens beside a completed row-2 tile or under a completed column.
  const board = [
    { row_index: 1, col_index: 0, task_id: 'a' },
    { row_index: 1, col_index: 1, task_id: 'b' },
    { row_index: 1, col_index: 2, task_id: 'c' },
    { row_index: 2, col_index: 0, task_id: 'd' },
    { row_index: 2, col_index: 1, task_id: 'e' },
    { row_index: 2, col_index: 2, task_id: 'f' },
  ];
  const required = new Map([['b', { required_count: 2 }]]);

  it('dates completions by the approval that reached the count, and unlocks from them', () => {
    const t = tileTimeline(
      board,
      required,
      [
        { task_id: 'b', pet: false, at: 'T1' },
        { task_id: 'a', pet: false, at: 'T2' },
        { task_id: 'b', pet: false, at: 'T3' },
        { task_id: 'd', pet: false, at: 'T4' },
        { task_id: 'd', pet: false, at: 'T5' },
      ],
      'T0',
    );
    expect(t.get(tileKey(1, 1))).toEqual({ unlockedAt: 'T0', completedAt: 'T3' });
    expect(t.get(tileKey(2, 0))).toEqual({ unlockedAt: 'T2', completedAt: 'T4' });
    expect(t.get(tileKey(2, 1))).toEqual({ unlockedAt: 'T3' });
    // Wraps left from (2,0).
    expect(t.get(tileKey(2, 2))).toEqual({ unlockedAt: 'T4' });
  });

  it('a pet approval completes a tile whatever its count', () => {
    const t = tileTimeline(board, required, [{ task_id: 'b', pet: true, at: 'T1' }], 'T0');
    expect(t.get(tileKey(1, 1)).completedAt).toBe('T1');
    expect(t.get(tileKey(2, 1)).unlockedAt).toBe('T1');
    expect(t.get(tileKey(2, 0))).toEqual({});
  });
});

describe('taskProgress', () => {
  const zealot = {
    required_count: 4,
    parts: [
      { name: 'Helm', count: 1, option: 0 },
      { name: 'Top', count: 1, option: 0 },
      { name: 'Bottom', count: 1, option: 0 },
      { name: 'Boots', count: 1, option: 0 },
      { name: 'Amulet', count: 25, option: 1 },
    ],
  };
  const claims = (approved, pending = {}) => {
    const c = {};
    for (const [n, k] of Object.entries(approved)) countClaim(c, false, 'approved', n, k);
    for (const [n, k] of Object.entries(pending)) countClaim(c, false, 'pending', n, k);
    return c;
  };

  it('a plain tile needs its count; a pet finishes it', () => {
    expect(taskProgress({ required_count: 3 }, { approved: 2, pending: 1 })).toEqual({
      approved: 2,
      required: 3,
      done: false,
      covered: true,
    });
    expect(taskProgress({ required_count: 3 }, { petApproved: 1 }).done).toBe(true);
  });

  it('either alternative finishes a tile with options; they never add up', () => {
    expect(taskProgress(zealot, claims({ Helm: 1, Top: 1, Bottom: 1, Boots: 1 })).done).toBe(true);
    expect(taskProgress(zealot, claims({ Amulet: 25 })).done).toBe(true);
    const mixed = taskProgress(zealot, claims({ Helm: 1, Top: 1, Amulet: 20 }));
    expect(mixed).toEqual({ approved: 20, required: 25, done: false, covered: false });
  });

  it('shows the closest alternative, the shorter one when nothing is in', () => {
    expect(taskProgress(zealot, {})).toMatchObject({ approved: 0, required: 4 });
    expect(taskProgress(zealot, claims({ Helm: 1 }))).toMatchObject({ approved: 1, required: 4 });
    expect(taskProgress(zealot, claims({ Helm: 1 }, { Top: 1, Bottom: 1, Boots: 1 })).covered).toBe(
      true,
    );
  });

  it('a piece counts only up to its own count', () => {
    const t = {
      parts: [
        { name: 'A', count: 1 },
        { name: 'B', count: 1 },
      ],
    };
    expect(taskProgress(t, claims({ A: 2 }))).toMatchObject({
      approved: 1,
      required: 2,
      done: false,
    });
  });

  it('claims sent before the tile had pieces fill the pieces still missing', () => {
    const ward = {
      parts: ['M1', 'M2', 'M3', 'O1', 'O2', 'O3'].map((name, i) => ({
        name,
        count: 1,
        option: i < 3 ? 0 : 1,
      })),
    };
    expect(taskProgress(ward, { approved: 3 })).toMatchObject({ approved: 3, done: true });
    expect(taskProgress(ward, { approved: 1, pending: 1 })).toMatchObject({
      approved: 1,
      covered: false,
    });
    const one = countClaim({ approved: 1 }, false, 'approved', 'M1');
    expect(taskProgress(ward, one)).toMatchObject({ approved: 2, required: 3 });
  });

  it('tileTimeline dates a tile with options by the approval that finished one alternative', () => {
    const board = [{ row_index: 1, col_index: 0, task_id: 'z' }];
    const at = (part, when) => ({ task_id: 'z', pet: false, part, at: when });
    const t = tileTimeline(
      board,
      new Map([['z', zealot]]),
      [
        at('Helm', 'T1'),
        at('Amulet', 'T2'),
        at('Top', 'T3'),
        at('Bottom', 'T4'),
        at('Boots', 'T5'),
      ],
      'T0',
    );
    expect(t.get(tileKey(1, 0)).completedAt).toBe('T5');
  });
});
