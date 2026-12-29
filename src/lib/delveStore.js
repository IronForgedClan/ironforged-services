/**
 * Delve board data access on EVENT_TRACK_DB: task pools, per-team boards, claim status, the
 * viewer's team. Used by routes/delve.js, routes/dropInbox.js and lib/pluginSeasonalView.js.
 */

import {
  DELVE_COLS,
  DELVE_ROWS,
  boardDims,
  computeUnlocked,
  countClaim,
  partOptions,
  shuffle,
  taskProgress,
  tileKey,
} from './delve.js';
import { getSeasonalTeams, normalizeMember, resolveRosterEventId } from './seasonalTeams.js';
import { resolveInboxScreenshotKey } from './dropInbox.js';

const httpError = (message, status = 400) => Object.assign(new Error(message), { status });

/** Screenshots a tile needs (1-50); blank means 1. */
const MAX_COUNT = 50;
const MAX_PARTS = 20;

/**
 * A tile's named pieces ("one of each" tiles). undefined: not given, keep what's saved. null or []: no pieces.
 * Otherwise each piece needs a unique name (any case) and a count. `option` (0, 1, ...) splits them into
 * alternatives, any one of which finishes the tile; it is dropped when every piece is in the same one.
 * @returns {Array<{name:string,count:number,option?:number}>|null|undefined}
 */
function parseParts(raw) {
  if (raw === undefined) return undefined;
  if (raw == null || (Array.isArray(raw) && raw.length === 0)) return null;
  if (!Array.isArray(raw) || raw.length > MAX_PARTS)
    throw httpError(`parts must be a list of up to ${MAX_PARTS} pieces`);
  const seen = new Set();
  const parts = raw.map((p) => {
    const name = String(p?.name || '').trim();
    if (!name || name.length > 80) throw httpError('each piece needs a name (up to 80 characters)');
    if (seen.has(name.toLowerCase())) throw httpError(`piece "${name}" is listed twice`);
    seen.add(name.toLowerCase());
    const count = parseCount(p?.count, `count for "${name}"`);
    if (p?.option == null) return { name, count };
    const option = Number(p.option);
    if (!Number.isInteger(option) || option < 0 || option >= MAX_PARTS)
      throw httpError(`option for "${name}" must be 0-${MAX_PARTS - 1}`);
    return { name, count, option };
  });
  if (new Set(parts.map((p) => p.option ?? 0)).size < 2)
    return parts.map(({ name, count }) => ({ name, count }));
  return parts;
}

/** @returns {Array<{name:string,count:number}>|null} Saved pieces, or null for a plain-count tile. */
function readParts(json) {
  try {
    const parts = json ? JSON.parse(json) : null;
    return Array.isArray(parts) && parts.length ? parts : null;
  } catch {
    return null;
  }
}

/** Each alternative's total; the tile's required count is the shortest one. */
const optionTotals = (parts) => partOptions(parts).map((o) => o.reduce((n, p) => n + p.count, 0));
/** An OSRS item id for the tile icon, or null when blank. */
function parseItemId(raw, where = 'item_id') {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 1_000_000)
    throw httpError(`${where} must be an OSRS item id`);
  return n;
}

function parseCount(raw, where = 'required_count') {
  if (raw == null || raw === '') return 1;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_COUNT)
    throw httpError(`${where} must be 1-${MAX_COUNT}`);
  return n;
}

/** The event's board size (rows x columns), falling back to 9 x 15. */
export async function getBoardDims(db, eventId) {
  const row = await db
    .prepare('SELECT board_rows, board_cols FROM seasonal_events WHERE id = ?')
    .bind(eventId)
    .first();
  return {
    rows: Number(row?.board_rows) || DELVE_ROWS,
    cols: Number(row?.board_cols) || DELVE_COLS,
  };
}

/** Case/space/underscore-insensitive RSN key (hyphens stay distinct, as in OSRS names). */
const rsnKey = (v) =>
  String(normalizeMember(v) ?? '')
    .toLowerCase()
    .replace(/[\s_]+/g, ' ')
    .trim();

export async function listDelveTasks(db, eventId) {
  const { results } = await db
    .prepare(
      'SELECT id, row_index, title, description, proof_hint, required_count, position, item_id, auto_approve, parts_json FROM delve_tasks WHERE event_id = ? ORDER BY row_index, position, created_at, id',
    )
    .bind(eventId)
    .all();
  return (results || []).map(({ parts_json, ...t }) => ({ ...t, parts: readParts(parts_json) }));
}

export async function saveDelveTask(db, eventId, input) {
  const { rows, cols } = await getBoardDims(db, eventId);
  const row = Number(input.row_index);
  if (!Number.isInteger(row) || row < 1 || row > rows)
    throw httpError(`row_index must be 1-${rows}`);
  const title = String(input.title || '').trim();
  if (!title) throw httpError('title is required');
  const description = String(input.description || '').trim() || null;
  const proof_hint = String(input.proof_hint || '').trim() || null;
  const item_id = parseItemId(input.item_id);
  // Left out on an edit keeps the current value; new tasks default on.
  const autoApprove = input.auto_approve == null ? null : input.auto_approve ? 1 : 0;
  const id = String(input.id || '').trim() || crypto.randomUUID();
  const parts = parseParts(input.parts);
  // A tile with pieces needs exactly their total; the count field only applies without them. Pieces left
  // out keep the saved ones, and with them the saved total (done in the upsert, without an extra read).
  const totals = parts ? optionTotals(parts) : null;
  if (totals?.some((n) => n > MAX_COUNT))
    throw httpError(`pieces add up to more than ${MAX_COUNT}`);
  const required_count = totals ? Math.min(...totals) : parseCount(input.required_count);
  const keepParts = parts === undefined ? 1 : 0;
  // Adding to a row, or moving a task into it, must not push it past the column count (boards need
  // exactly that many per row).
  const others = await db
    .prepare(
      'SELECT COUNT(*) AS n FROM delve_tasks WHERE event_id = ? AND row_index = ? AND id != ?',
    )
    .bind(eventId, row, id)
    .first();
  if ((others?.n ?? 0) >= cols) throw httpError(`row ${row} is full (${cols} tasks)`, 409);
  const res = await db
    .prepare(
      `INSERT INTO delve_tasks (id, event_id, row_index, title, description, proof_hint, required_count, item_id, position, auto_approve, parts_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position) + 1, 0) FROM delve_tasks WHERE event_id = ? AND row_index = ?), COALESCE(?, 1), ?)
       ON CONFLICT(id) DO UPDATE SET row_index = excluded.row_index, title = excluded.title,
         description = excluded.description, proof_hint = excluded.proof_hint,
         item_id = excluded.item_id, auto_approve = COALESCE(?, delve_tasks.auto_approve),
         parts_json = CASE WHEN ? = 1 THEN delve_tasks.parts_json ELSE excluded.parts_json END,
         required_count = CASE WHEN ? = 1 AND delve_tasks.parts_json IS NOT NULL
           THEN delve_tasks.required_count ELSE excluded.required_count END
       WHERE delve_tasks.event_id = excluded.event_id`,
    )
    .bind(
      id,
      eventId,
      row,
      title,
      description,
      proof_hint,
      required_count,
      item_id,
      eventId,
      row,
      autoApprove,
      parts ? JSON.stringify(parts) : null,
      autoApprove,
      keepParts,
      keepParts,
    )
    .run();
  if (!(res?.meta?.changes > 0)) throw httpError(`task id ${id} belongs to another event`, 409);
  return { id, row_index: row, title, description, proof_hint, required_count, item_id };
}

/**
 * Adds many tasks in one batch, or replaces every task (and board) of the event when `replace`.
 * Validates everything first and refuses a row that would exceed the column count, so a bad file
 * writes nothing.
 */
export async function bulkSaveDelveTasks(db, eventId, input, { replace = false } = {}) {
  const { rows: maxRow, cols: maxCols } = await getBoardDims(db, eventId);
  if (!Array.isArray(input) || input.length === 0)
    throw httpError('tasks must be a non-empty array');
  const rows = input.map((t, i) => {
    const row = Number(t?.row_index);
    if (!Number.isInteger(row) || row < 1 || row > maxRow)
      throw httpError(`line ${i + 1}: row must be 1-${maxRow}`);
    const title = String(t?.title || '').trim();
    if (!title) throw httpError(`line ${i + 1}: title is required`);
    return {
      id: crypto.randomUUID(),
      row_index: row,
      title,
      description: String(t?.description || '').trim() || null,
      proof_hint: String(t?.proof_hint || '').trim() || null,
      required_count: parseCount(t?.required_count, `line ${i + 1}: count`),
      item_id: parseItemId(t?.item_id, `line ${i + 1}: item_id`),
    };
  });
  const counts = Array(maxRow + 1).fill(0);
  const nextPos = Array(maxRow + 1).fill(0);
  if (!replace) {
    for (const t of await listDelveTasks(db, eventId)) {
      counts[t.row_index] += 1;
      nextPos[t.row_index] = Math.max(nextPos[t.row_index], (t.position ?? 0) + 1);
    }
  }
  // Upload order becomes the row order (used when a row's shuffle is off).
  for (const t of rows) {
    counts[t.row_index] += 1;
    t.position = nextPos[t.row_index]++;
  }
  const over = counts.findIndex((n) => n > maxCols);
  if (over > 0) throw httpError(`row ${over} would have ${counts[over]} tasks (max ${maxCols})`);

  const stmts = replace
    ? [
        db.prepare('DELETE FROM delve_boards WHERE event_id = ?').bind(eventId),
        db.prepare('DELETE FROM delve_tasks WHERE event_id = ?').bind(eventId),
      ]
    : [];
  for (const t of rows) {
    stmts.push(
      db
        .prepare(
          'INSERT INTO delve_tasks (id, event_id, row_index, title, description, proof_hint, required_count, item_id, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          t.id,
          eventId,
          t.row_index,
          t.title,
          t.description,
          t.proof_hint,
          t.required_count,
          t.item_id,
          t.position,
        ),
    );
  }
  await db.batch(stmts);
  return rows;
}

export async function deleteDelveTask(db, eventId, id) {
  const res = await db
    .prepare('DELETE FROM delve_tasks WHERE event_id = ? AND id = ?')
    .bind(eventId, id)
    .run();
  return (res?.meta?.changes ?? 0) > 0;
}

/** Rows whose shuffle is turned off: they keep task order for every team. */
export async function getFixedRows(db, eventId) {
  const { results } = await db
    .prepare('SELECT row_index FROM delve_rows WHERE event_id = ? AND shuffle = 0')
    .bind(eventId)
    .all();
  return (results || []).map((r) => r.row_index);
}

export async function setRowShuffle(db, eventId, row, shuffleOn) {
  const { rows } = await getBoardDims(db, eventId);
  if (!Number.isInteger(row) || row < 1 || row > rows) throw httpError(`row must be 1-${rows}`);
  await db
    .prepare(
      `INSERT INTO delve_rows (event_id, row_index, shuffle) VALUES (?, ?, ?)
       ON CONFLICT(event_id, row_index) DO UPDATE SET shuffle = excluded.shuffle`,
    )
    .bind(eventId, row, shuffleOn ? 1 : 0)
    .run();
  return { row_index: row, shuffle: Boolean(shuffleOn) };
}

/** Sets a row's task order (used when its shuffle is off). `taskIds` must be exactly the row's current tasks. */
export async function reorderDelveRow(db, eventId, row, taskIds) {
  const { rows } = await getBoardDims(db, eventId);
  if (!Number.isInteger(row) || row < 1 || row > rows) throw httpError(`row must be 1-${rows}`);
  const current = (await listDelveTasks(db, eventId))
    .filter((t) => t.row_index === row)
    .map((t) => t.id);
  const ids = Array.isArray(taskIds) ? taskIds.map(String) : [];
  const same =
    ids.length === current.length &&
    new Set(ids).size === ids.length &&
    ids.every((id) => current.includes(id));
  if (!same) throw httpError(`task_ids must be exactly row ${row}'s ${current.length} tasks`);
  if (!ids.length) return { row_index: row, task_ids: [] };
  await db.batch(
    ids.map((id, i) =>
      db
        .prepare('UPDATE delve_tasks SET position = ? WHERE event_id = ? AND id = ?')
        .bind(i, eventId, id),
    ),
  );
  return { row_index: row, task_ids: ids };
}

/**
 * Lays each row's tasks across the columns for every slot: shuffled per team, or in task order when
 * the row's shuffle is off. Throws unless every row's pool has exactly one task per column.
 */
export async function generateDelveBoards(db, eventId, teamSlots, { onlyMissing = false } = {}) {
  const tasks = await listDelveTasks(db, eventId);
  const fixed = new Set(await getFixedRows(db, eventId));
  const { rows, cols } = await getBoardDims(db, eventId);
  const pools = Array.from({ length: rows + 1 }, () => []);
  for (const t of tasks) {
    if (t.row_index > rows)
      throw httpError(
        `row ${t.row_index} is past the board's ${rows} rows; move or delete its tasks`,
      );
    pools[t.row_index].push(t.id);
  }
  for (let r = 1; r <= rows; r++) {
    if (pools[r].length !== cols)
      throw httpError(`row ${r} needs ${cols} tasks, has ${pools[r].length}`);
  }
  const generated = [];
  for (const slot of teamSlots) {
    if (onlyMissing) {
      const have = await db
        .prepare('SELECT 1 AS x FROM delve_boards WHERE event_id = ? AND team_slot = ? LIMIT 1')
        .bind(eventId, slot)
        .first();
      if (have) continue;
    }
    const stmts = [
      db
        .prepare('DELETE FROM delve_boards WHERE event_id = ? AND team_slot = ?')
        .bind(eventId, slot),
    ];
    for (let r = 1; r <= rows; r++) {
      (fixed.has(r) ? pools[r] : shuffle(pools[r])).forEach((taskId, c) =>
        stmts.push(
          db
            .prepare(
              'INSERT INTO delve_boards (event_id, team_slot, row_index, col_index, task_id) VALUES (?, ?, ?, ?, ?)',
            )
            .bind(eventId, slot, r, c, taskId),
        ),
      );
    }
    await db.batch(stmts);
    generated.push(slot);
  }
  return { generated };
}

export async function getDelveBoard(db, eventId, slot) {
  const { results } = await db
    .prepare(
      'SELECT row_index, col_index, task_id FROM delve_boards WHERE event_id = ? AND team_slot = ? ORDER BY row_index, col_index',
    )
    .bind(eventId, slot)
    .all();
  return results || [];
}

/**
 * taskId -> { approved, pending, petApproved, petPending, parts? } claim counts (rejected ignored). Pet claims are
 * counted apart from screenshot claims; `parts` has per-piece counts. `excludeId` leaves one inbox row out.
 */
export async function getDelveClaimStatus(db, eventId, slot, { excludeId = null } = {}) {
  const { results } = await db
    .prepare(
      `SELECT delve_task_id, reviewed_status, delve_pet, delve_part, COUNT(*) AS n FROM drop_inbox
       WHERE event_id = ? AND team_slot = ? AND delve_task_id IS NOT NULL AND reviewed_status IN ('pending','approved')
         AND id IS NOT ?
       GROUP BY delve_task_id, reviewed_status, delve_pet, delve_part`,
    )
    .bind(eventId, slot, excludeId)
    .all();
  const map = new Map();
  for (const r of results || []) {
    const c = map.get(r.delve_task_id) ?? {
      approved: 0,
      pending: 0,
      petApproved: 0,
      petPending: 0,
    };
    countClaim(c, Boolean(r.delve_pet), r.reviewed_status, r.delve_part, Number(r.n));
    map.set(r.delve_task_id, c);
  }
  return map;
}

/** The team's non-pet claims (pending and approved, or `approvedOnly`) for one named piece of a tile. */
export async function countPartClaims(
  db,
  eventId,
  slot,
  taskId,
  part,
  { excludeId = null, approvedOnly = false } = {},
) {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM drop_inbox
       WHERE event_id = ? AND team_slot = ? AND delve_task_id = ? AND delve_part = ? AND delve_pet = 0
         AND reviewed_status IN ('approved', ?) AND id IS NOT ?`,
    )
    .bind(eventId, slot, taskId, part, approvedOnly ? 'approved' : 'pending', excludeId)
    .first();
  return Number(row?.n ?? 0);
}

/** Rows where the team has a pet claim pending or approved (`approvedOnly` counts approved ones only). */
export function petRowsUsed(board, status, { approvedOnly = false } = {}) {
  const rows = new Set();
  for (const b of board) {
    const c = status.get(b.task_id);
    if (c && (c.petApproved || (!approvedOnly && c.petPending))) rows.add(b.row_index);
  }
  return rows;
}

/** Board tiles (as tileKeys) that are finished: see taskProgress. */
export function completedTileKeys(board, tasksById, status) {
  const done = new Set();
  for (const b of board) {
    if (taskProgress(tasksById.get(b.task_id), status.get(b.task_id)).done)
      done.add(tileKey(b.row_index, b.col_index));
  }
  return done;
}

/**
 * `rsn` plus every name linked to it through the `rsn.aliases` config: a JSON object of Discord id ->
 * extra RSNs, e.g. {"357165893135892482": ["x flavored"]}. The account's clan_members RSN and its extras
 * are one player, so any of them finds that player's team.
 * @returns {Promise<Set<string>>} rsnKeys
 */
export async function linkedRsnKeys(db, rsn) {
  const keys = new Set([rsnKey(rsn)]);
  const row = await db
    .prepare("SELECT value FROM clan_app_config WHERE key = 'rsn.aliases'")
    .first()
    .catch(() => null);
  let aliases = {};
  try {
    aliases = JSON.parse(row?.value || '{}') || {};
  } catch {
    // A malformed value links nothing rather than breaking team lookups.
  }
  const entries = Object.entries(aliases).filter(([, extra]) => Array.isArray(extra));
  if (!entries.length) return keys;
  const { results } = await db
    .prepare(
      `SELECT discord_id, rsn FROM clan_members WHERE discord_id IN (${entries.map(() => '?').join(',')})`,
    )
    .bind(...entries.map(([id]) => String(id)))
    .all();
  const primary = new Map((results || []).map((r) => [String(r.discord_id), r.rsn]));
  for (const [discordId, extra] of entries) {
    const names = [primary.get(String(discordId)), ...extra].filter(Boolean).map(rsnKey);
    if (names.some((k) => keys.has(k))) names.forEach((k) => keys.add(k));
  }
  return keys;
}

/** @returns {Promise<{slot:number,name:string|undefined,color:string|undefined,rsn:string}|null>} */
export async function findTeamByRsn(env, rsn) {
  const { eventId } = await resolveRosterEventId(env);
  if (!eventId) return null;
  const { teams } = await getSeasonalTeams(env.EVENT_TRACK_DB, eventId);
  const keys = await linkedRsnKeys(env.EVENT_TRACK_DB, rsn);
  const team = teams.find((t) => t.members.some((m) => keys.has(rsnKey(m))));
  return team
    ? { slot: team.slot, name: team.name, color: team.color, rsn, members: team.members }
    : null;
}

/** The team member matching `rsn` (any case, spaces or underscores), as the roster spells it, or null. */
export function findTeamMember(team, rsn) {
  const want = rsnKey(rsn);
  return (team?.members ?? []).find((m) => rsnKey(m) === want) ?? null;
}

/**
 * The team's Delve claims, newest first, for teammates to see on the board. Rejected ones carry staff's
 * review_note and reviewed_at so players learn why; on other claims those are null (a note there is staff's
 * own). image_key is the R2 key of the screenshot (served by /media/).
 */
export async function listTeamSubmissions(db, eventId, slot) {
  const { results } = await db
    .prepare(
      `SELECT d.id, d.delve_task_id AS task_id, t.title, t.row_index AS row, d.rsn, d.reviewed_status AS status,
              d.delve_pet AS pet, d.delve_part AS part, d.created_at AS submitted_at, d.screenshot_url, d.data_json,
              CASE WHEN d.reviewed_status = 'rejected' THEN d.review_note END AS review_note,
              CASE WHEN d.reviewed_status = 'rejected' THEN d.reviewed_at END AS reviewed_at
       FROM drop_inbox d LEFT JOIN delve_tasks t ON t.id = d.delve_task_id
       WHERE d.event_id = ? AND d.team_slot = ? AND d.delve_task_id IS NOT NULL
         AND d.reviewed_status IN ('pending','approved','rejected')
       ORDER BY d.created_at DESC, d.id DESC LIMIT 200`,
    )
    .bind(eventId, slot)
    .all();
  return (results || []).map(({ screenshot_url, data_json, ...r }) => ({
    ...r,
    pet: Boolean(r.pet),
    image_key: resolveInboxScreenshotKey({ screenshot_url, data_json }),
  }));
}

/** @returns {Promise<{slot:number,name:string|undefined,color:string|undefined,rsn:string}|null>} */
export async function resolveViewerTeam(env, user) {
  const db = env.EVENT_TRACK_DB;
  const member = user?.discord_id
    ? await db
        .prepare('SELECT rsn FROM clan_members WHERE discord_id = ?')
        .bind(String(user.discord_id))
        .first()
    : null;
  const rsn = String(member?.rsn || user?.rsn || '').trim();

  const preview = env.PREVIEW;
  if (preview?.kind === 'rank' && preview.realDiscordId === String(user?.discord_id)) {
    if (preview.teamSlot == null) return null;
    const { eventId } = await resolveRosterEventId(env);
    const { teams } = eventId ? await getSeasonalTeams(db, eventId) : { teams: [] };
    const t = teams.find((x) => x.slot === preview.teamSlot);
    // The rsn is written to drop_inbox on claims, so it is the admin's own (or 'preview'), never a roster member's.
    return t
      ? { slot: t.slot, name: t.name, color: t.color, rsn: rsn || 'preview', members: t.members }
      : null;
  }
  return rsn ? findTeamByRsn(env, rsn) : null;
}

/**
 * Tile states for one team. Only non-locked tiles get a task and progress, unless `full` (staff view).
 * completed: finished (taskProgress). pending: what's been sent would finish it (or a pet claim) once
 * reviewed. open: more can be submitted. progress counts the closest alternative of a tile with pieces.
 */
export function buildTiles(board, tasksById, status, full = false) {
  const done = completedTileKeys(board, tasksById, status);
  const unlocked = computeUnlocked(done, boardDims(board));
  return board.map((b) => {
    const key = tileKey(b.row_index, b.col_index);
    const t = tasksById.get(b.task_id);
    const c = status.get(b.task_id) ?? {};
    const { pending = 0, petApproved = 0, petPending = 0 } = c;
    const { approved, required, covered } = taskProgress(t, c);
    const waiting = covered || petPending > 0;
    const state = done.has(key)
      ? 'completed'
      : !unlocked.has(key)
        ? 'locked'
        : waiting
          ? 'pending'
          : 'open';
    if (state === 'locked' && !full) return { row: b.row_index, col: b.col_index, state };
    const pet = petApproved ? 'approved' : petPending ? 'pending' : null;
    return {
      row: b.row_index,
      col: b.col_index,
      state,
      progress: { approved, pending, required, pet },
      task: {
        id: b.task_id,
        title: t?.title ?? '',
        description: t?.description ?? null,
        proof_hint: t?.proof_hint ?? null,
        required_count: t?.required_count ?? 1,
        item_id: t?.item_id ?? null,
        parts: t?.parts ?? null,
      },
    };
  });
}

/**
 * Staging debug: drops every generated board and Delve claim for the event, plus tasks in rows past the board
 * (left behind when the board shrinks), so boards can be regenerated from a clean slate.
 */
export async function resetDelveEvent(db, eventId) {
  const { rows } = await getBoardDims(db, eventId);
  const teams = await db
    .prepare('SELECT COUNT(DISTINCT team_slot) AS n FROM delve_boards WHERE event_id = ?')
    .bind(eventId)
    .first();
  const [, claims, tasks] = await db.batch([
    db.prepare('DELETE FROM delve_boards WHERE event_id = ?').bind(eventId),
    db
      .prepare('DELETE FROM drop_inbox WHERE event_id = ? AND delve_task_id IS NOT NULL')
      .bind(eventId),
    db.prepare('DELETE FROM delve_tasks WHERE event_id = ? AND row_index > ?').bind(eventId, rows),
  ]);
  return {
    boards: Number(teams?.n ?? 0),
    claims: claims.meta?.changes ?? 0,
    tasks: tasks.meta?.changes ?? 0,
  };
}

/**
 * Why approving Delve claim `id` must be refused, or null. Counts every other claim (this row left out):
 * refuse when the tile already has all the approvals it needs, or isn't unlocked by the team's completed tiles.
 */
export async function delveApproveBlock(db, id) {
  const row = await db
    .prepare(
      'SELECT event_id, team_slot, delve_task_id, delve_pet, delve_part FROM drop_inbox WHERE id = ?',
    )
    .bind(id)
    .first();
  if (!row?.delve_task_id) return null;
  const [board, status, tasks] = await Promise.all([
    getDelveBoard(db, row.event_id, row.team_slot),
    getDelveClaimStatus(db, row.event_id, row.team_slot, { excludeId: id }),
    listDelveTasks(db, row.event_id),
  ]);
  const tile = board.find((b) => b.task_id === row.delve_task_id);
  if (!tile) return null;
  const tasksById = new Map(tasks.map((t) => [t.id, t]));
  if (taskProgress(tasksById.get(row.delve_task_id), status.get(row.delve_task_id)).done)
    return 'Tile already complete';
  const piece = row.delve_part
    ? tasksById.get(row.delve_task_id)?.parts?.find((p) => p.name === row.delve_part)
    : null;
  if (
    piece &&
    (await countPartClaims(db, row.event_id, row.team_slot, row.delve_task_id, piece.name, {
      excludeId: id,
      approvedOnly: true,
    })) >= piece.count
  )
    return `${piece.name} is already approved`;
  if (row.delve_pet && petRowsUsed(board, status, { approvedOnly: true }).has(tile.row_index)) {
    return 'Pet already used in this row';
  }
  const done = completedTileKeys(board, tasksById, status);
  return computeUnlocked(done, boardDims(board)).has(tileKey(tile.row_index, tile.col_index))
    ? null
    : 'Tile is locked';
}
