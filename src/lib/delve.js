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
