/**
 * Delve board pure logic (unlock rule, shuffle, size limits, event window) for lib/delveStore.js
 * and the Delve, drop inbox, sign-up and seasonal routes. Rows are 1-based, columns 0-based;
 * columns wrap left/right, rows don't. Events set their size (board_rows/cols); these are defaults.
 */

export const DELVE_ROWS = 9;
export const DELVE_COLS = 15;
export const DELVE_LIMITS = { rows: [3, 12], cols: [5, 20] };

/** Size of a generated board, read from its own cells. */
export function boardDims(board) {
  let rows = 0;
  let cols = 0;
  for (const b of board) {
    rows = Math.max(rows, b.row_index);
    cols = Math.max(cols, b.col_index + 1);
  }
  return { rows: rows || DELVE_ROWS, cols: cols || DELVE_COLS };
}

/** @param {number} row 1-based @param {number} col 0-based */
export const tileKey = (row, col) => `${row}:${col}`;

/**
 * Tiles the player may attempt (completed tiles included).
 * Open when: row 1; or a left/right neighbour (wrapping) is complete; or every tile above in the column is complete.
 * @param {Set<string>} completed tileKeys
 * @param {{ rows?: number, cols?: number }} [dims] board size (defaults 9 x 15)
 * @returns {Set<string>}
 */
export function computeUnlocked(completed, { rows = DELVE_ROWS, cols = DELVE_COLS } = {}) {
  const unlocked = new Set();
  for (let r = 1; r <= rows; r++) {
    for (let c = 0; c < cols; c++) {
      const open =
        r === 1 ||
        completed.has(tileKey(r, c)) ||
        completed.has(tileKey(r, (c + cols - 1) % cols)) ||
        completed.has(tileKey(r, (c + 1) % cols)) ||
        Array.from({ length: r - 1 }, (_, i) => i + 1).every((k) => completed.has(tileKey(k, c)));
      if (open) unlocked.add(tileKey(r, c));
    }
  }
  return unlocked;
}

/** shortcut: modulo bias on a uint32 is negligible for n <= 135, fine for a bingo shuffle. */
const cryptoInt = (n) => crypto.getRandomValues(new Uint32Array(1))[0] % n;

/**
 * Fisher-Yates; returns a new array.
 * @param {string[]} ids
 * @param {(n: number) => number} [randomInt] integer in [0, n)
 * @returns {string[]}
 */
export function shuffle(ids, randomInt = cryptoInt) {
  const a = [...ids];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** @param {{starts_at: string, ends_at: string}} event @param {number} nowMs */
export const isDelveLive = (event, nowMs) =>
  Date.parse(event.starts_at) <= nowMs && nowMs < Date.parse(event.ends_at);

/** @param {{ends_at: string}} event @param {number} nowMs */
export const isDelveEnded = (event, nowMs) => nowMs >= Date.parse(event.ends_at);

/**
 * A tile's alternatives: its pieces grouped by `option`. Pieces without one form a single group.
 * @param {Array<{name:string,count:number,option?:number}>} parts
 * @returns {Array<Array<{name:string,count:number,option?:number}>>}
 */
export function partOptions(parts) {
  const groups = new Map();
  for (const p of parts) {
    const k = p.option ?? 0;
    groups.set(k, [...(groups.get(k) ?? []), p]);
  }
  return [...groups.values()];
}

/**
 * How far one tile is, from its claim counts `c` ({approved, pending, petApproved, parts: {name: {approved,
 * pending}}}). A plain tile needs `required_count` screenshots. A tile with pieces follows its closest
 * alternative: each piece counts up to its own count, and every piece of one alternative finishes the tile.
 * An approved pet finishes any tile.
 * @returns {{approved:number, required:number, done:boolean, covered:boolean}} covered: approved plus pending
 *   claims would finish it, so nothing more can be sent
 */
export function taskProgress(task, c = {}) {
  const pet = Boolean(c.petApproved);
  if (!task?.parts?.length) {
    const required = task?.required_count ?? 1;
    const approved = c.approved ?? 0;
    return {
      approved,
      required,
      done: pet || approved >= required,
      covered: approved + (c.pending ?? 0) >= required,
    };
  }
  // Claims sent before the tile had pieces name none; they fill whichever pieces an alternative still lacks.
  const closest = (countOf, total) => {
    const named = task.parts.reduce((n, p) => n + countOf(p.name), 0);
    const loose = Math.max(0, total - named);
    let top = null;
    for (const option of partOptions(task.parts)) {
      const need = option.reduce((n, p) => n + p.count, 0);
      const got = option.reduce((n, p) => n + Math.min(countOf(p.name), p.count), 0);
      const have = Math.min(need, got + loose);
      // Higher share done wins; on a tie the shorter alternative.
      if (
        !top ||
        have * top.need > top.have * need ||
        (have * top.need === top.have * need && need < top.need)
      )
        top = { have, need };
    }
    return top;
  };
  const piece = (name) => c.parts?.[name] ?? {};
  const a = closest((name) => piece(name).approved ?? 0, c.approved ?? 0);
  const all = closest(
    (name) => (piece(name).approved ?? 0) + (piece(name).pending ?? 0),
    (c.approved ?? 0) + (c.pending ?? 0),
  );
  return {
    approved: a.have,
    required: a.need,
    done: pet || a.have >= a.need,
    covered: all.have >= all.need,
  };
}

/**
 * When each tile was completed and unlocked, replayed from the team's approvals in review order.
 * completedAt: the review that finished the tile (see taskProgress), or the first approved pet claim.
 * unlockedAt: `startsAt` for row 1, otherwise the completion that first opened the tile.
 * Times are staff review times, so a re-review moves them; tiles never reached are absent.
 * @param {Array<{row_index:number,col_index:number,task_id:string}>} board
 * @param {Map<string,{required_count?:number,parts?:Array}>} tasksById
 * @param {Array<{task_id:string,pet:boolean,part?:string|null,at:string}>} approvals oldest first
 * @param {string} startsAt
 * @returns {Map<string,{completedAt?:string,unlockedAt?:string}>} tileKey -> times
 */
export function tileTimeline(board, tasksById, approvals, startsAt) {
  const dims = boardDims(board);
  const keyByTask = new Map(board.map((b) => [b.task_id, tileKey(b.row_index, b.col_index)]));
  const times = new Map(board.map((b) => [tileKey(b.row_index, b.col_index), {}]));
  const counts = new Map();
  const completed = new Set();
  const markUnlocked = (at) => {
    for (const k of computeUnlocked(completed, dims)) {
      const t = times.get(k);
      if (t && !t.unlockedAt) t.unlockedAt = at;
    }
  };
  markUnlocked(startsAt);
  for (const a of approvals) {
    const key = keyByTask.get(a.task_id);
    if (!key || completed.has(key)) continue;
    const c = counts.get(key) ?? { approved: 0, petApproved: 0, parts: {} };
    countClaim(c, a.pet, 'approved', a.part);
    counts.set(key, c);
    if (!taskProgress(tasksById.get(a.task_id), c).done) continue;
    completed.add(key);
    times.get(key).completedAt = a.at;
    markUnlocked(a.at);
  }
  return times;
}

/**
 * Adds one claim to a task's counts (the shape taskProgress reads). Pet claims count apart; a named piece
 * also counts under `parts`.
 * @param {{approved?:number,pending?:number,petApproved?:number,petPending?:number,parts?:object}} c
 * @param {boolean} pet @param {'approved'|'pending'} status @param {string|null} [part] @param {number} [n]
 */
export function countClaim(c, pet, status, part, n = 1) {
  if (pet) {
    const k = status === 'approved' ? 'petApproved' : 'petPending';
    c[k] = (c[k] ?? 0) + n;
    return c;
  }
  c[status] = (c[status] ?? 0) + n;
  if (part) {
    c.parts ??= {};
    const p = (c.parts[part] ??= { approved: 0, pending: 0 });
    p[status] += n;
  }
  return c;
}
