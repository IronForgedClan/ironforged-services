/**
 * Delve board routes under /clan/seasonal-event/delve, for the site's Delve page and its staff
 * editor. Members only ever see the tasks of tiles unlocked for their own team. "Delve staff" is
 * isDelveStaff: super admin, is_seasonal_team_member or admiral+.
 * - GET /icon/:itemId: public
 * - GET|POST /tasks, POST /tasks/bulk, PUT|DELETE /tasks/:id, PUT /rows/:row, PUT /rows/:row/order,
 *   POST /boards/generate, GET /live, GET /items, POST /debug/reset (staging only): signed in + Delve staff
 * - GET /board, POST /claims: signed in + seasonal read (claims also need a team and a live event)
 * - GET /teams: signed in + seasonal read; every team's name, colour and players plus the viewer's own
 *   slot, never progress
 * - POST /staff-override/complete: signed in + seasonal read + Delve staff
 */
import { json, error } from '../utils/response.js';
import { getAuthUser, getUserPermissions, isSuperAdmin } from '../utils/auth.js';
import { viewerHasAdmiralPlusAccess } from '../lib/staffRank.js';
import { getSeasonalTeams, resolveRosterEventId } from '../lib/seasonalTeams.js';
import { getActiveSeasonalEvent, requireSeasonalReadAccess } from './clan/seasonalEvent.js';
import { boardDims, computeUnlocked, isDelveEnded, isDelveLive, tileKey } from '../lib/delve.js';
import {
  buildTiles,
  bulkSaveDelveTasks,
  deleteDelveTask,
  generateDelveBoards,
  getDelveBoard,
  completedTileKeys,
  getDelveClaimStatus,
  getBoardDims,
  getFixedRows,
  petRowsUsed,
  reorderDelveRow,
  resetDelveEvent,
  setRowShuffle,
  listDelveTasks,
  resolveViewerTeam,
  saveDelveTask,
} from '../lib/delveStore.js';
import { insertDropInbox, reviewDropInbox } from '../lib/dropInbox.js';
import { scheduleSubmissionCheck } from '../lib/submissionCheck.js';
import { auditUser } from '../lib/audit.js';
import { getItemIcon, getItemMapping, searchItems } from '../lib/osrsItems.js';
import {
  sanitizeScreenshotName,
  uploadSeasonalScreenshot,
  validateScreenshot,
} from '../lib/seasonalDropSubmit.js';

const TASK_PATH = /^\/clan\/seasonal-event\/delve\/tasks(?:\/([^/]+))?$/;

/** Fail-safe: an unparseable starts_at counts as started. */
const hasStarted = (event) => {
  const t = Date.parse(event.starts_at);
  return !Number.isFinite(t) || t <= Date.now();
};

export async function isDelveStaff(user, env) {
  if (isSuperAdmin(user.discord_id, env)) return true;
  const perms = await getUserPermissions(user.discord_id, env);
  return (
    Boolean(perms?.includes?.('is_seasonal_team_member')) ||
    (await viewerHasAdmiralPlusAccess(user, env))
  );
}

const isStaging = (env) => env.ENVIRONMENT === 'staging';
/** Staff edits freeze at the start; staging never freezes so a live test event stays editable. */
const editLocked = (env, event) => hasStarted(event) && !isStaging(env);

/** Seasonal staff only: marks an open tile complete for the caller's team with approved claims, no screenshot. Audited. */
async function staffOverrideComplete(request, env, db, event, team, user) {
  if (!team) return error('You are not on a team', 403);
  const body = await request.json().catch(() => ({}));
  const taskId = String(body?.task_id || '').trim();
  if (!taskId) return error('task_id is required', 400);
  const board = await getDelveBoard(db, event.id, team.slot);
  const tile = board.find((b) => b.task_id === taskId);
  if (!tile) return error('Task not found', 404);
  const [status, tasks] = await Promise.all([
    getDelveClaimStatus(db, event.id, team.slot),
    listDelveTasks(db, event.id),
  ]);
  const tasksById = new Map(tasks.map((t) => [t.id, t]));
  const done = completedTileKeys(board, tasksById, status);
  const key = tileKey(tile.row_index, tile.col_index);
  if (done.has(key)) return error('Tile already complete', 409);
  if (!computeUnlocked(done, boardDims(board)).has(key)) return error('Tile is locked', 409);
  const required = tasksById.get(taskId)?.required_count ?? 1;
  const remaining = Math.max(1, required - (status.get(taskId)?.approved ?? 0));
  const by = `staff override: ${user.username || user.discord_id}`;
  for (let i = 0; i < remaining; i++) {
    const id = await insertDropInbox(db, {
      rsn: team.rsn,
      boss: `Delve row ${tile.row_index}`,
      item: `${tasksById.get(taskId)?.title || ''} (staff override)`,
      source: 'web',
      submitted_by: by,
      submitted_by_discord_id: String(user.discord_id || ''),
      event_id: event.id,
      team_slot: team.slot,
      delve_task_id: taskId,
    });
    await reviewDropInbox(db, id, { status: 'approved', reviewedBy: by, note: 'staff override' });
  }
  await auditUser(
    env,
    user,
    'delve.staff_override_complete',
    { event_id: event.id, team_slot: team.slot, task_id: taskId, approved: remaining },
    request,
  );
  return json({ ok: true, approved: remaining }, 201);
}

/** Staff routes: task pools, board generation, live view. Returns null when the path is not a staff route. */
async function handleStaffRoutes(request, env, url) {
  const { method } = request;
  const taskMatch = url.pathname.match(TASK_PATH);
  const taskId = taskMatch?.[1] ? decodeURIComponent(taskMatch[1]) : null;
  const isBulk = method === 'POST' && url.pathname === '/clan/seasonal-event/delve/tasks/bulk';
  const isTasks = (taskMatch && !taskId && (method === 'GET' || method === 'POST')) || isBulk;
  const isTask = taskMatch && taskId && (method === 'PUT' || method === 'DELETE');
  const isGenerate =
    method === 'POST' && url.pathname === '/clan/seasonal-event/delve/boards/generate';
  const isLive = method === 'GET' && url.pathname === '/clan/seasonal-event/delve/live';
  const isItems = method === 'GET' && url.pathname === '/clan/seasonal-event/delve/items';
  const rowMatch =
    method === 'PUT' && url.pathname.match(/^\/clan\/seasonal-event\/delve\/rows\/(\d+)$/);
  const orderMatch =
    method === 'PUT' && url.pathname.match(/^\/clan\/seasonal-event\/delve\/rows\/(\d+)\/order$/);
  const isReset =
    method === 'POST' &&
    url.pathname === '/clan/seasonal-event/delve/debug/reset' &&
    isStaging(env);
  if (
    !isTasks &&
    !isTask &&
    !isGenerate &&
    !isLive &&
    !rowMatch &&
    !orderMatch &&
    !isItems &&
    !isReset
  )
    return null;

  const db = env.EVENT_TRACK_DB;
  const user = await getAuthUser(request, env);
  if (!user) return error('Not authenticated', 401);
  if (!(await isDelveStaff(user, env))) return error('Forbidden', 403);
  const event = await getActiveSeasonalEvent(db);
  if (!event || event.event_type !== 'delve') return NO_EVENT();

  try {
    if (isItems) {
      // Item search for the tile icon picker (cached Wiki item list; no per-search outside calls).
      return json({
        items: searchItems(await getItemMapping(env), url.searchParams.get('q') || ''),
      });
    }
    if (isTasks && method === 'GET') {
      const [tasks, fixed_rows, dims] = await Promise.all([
        listDelveTasks(db, event.id),
        getFixedRows(db, event.id),
        getBoardDims(db, event.id),
      ]);
      // `locked` is the same start rule every write route enforces, so the page never looks unlocked when it isn't.
      return json({
        tasks,
        fixed_rows,
        rows: dims.rows,
        cols: dims.cols,
        starts_at: event.starts_at,
        locked: editLocked(env, event),
        ...(isStaging(env) ? { debug: true } : {}),
      });
    }
    // Staging debug: wipe boards, claims and rows past the board so a resized board can be regenerated.
    if (isReset) return json({ ok: true, ...(await resetDelveEvent(db, event.id)) });
    if (orderMatch) {
      // Late boards (filled after the start) must match the others, so order is frozen once it starts.
      if (editLocked(env, event)) return error('Tasks are locked once the event starts', 409);
      const body = await request.json().catch(() => ({}));
      return json(await reorderDelveRow(db, event.id, Number(orderMatch[1]), body?.task_ids));
    }
    if (rowMatch) {
      // Takes effect at the next Generate boards (before the start: every board; after: only missing ones).
      const body = await request.json().catch(() => ({}));
      if (typeof body?.shuffle !== 'boolean') return error('shuffle must be true or false', 400);
      return json(await setRowShuffle(db, event.id, Number(rowMatch[1]), body.shuffle));
    }
    if (isTasks || isTask) {
      const locked = () => error('Tasks are locked once the event starts', 409);
      if (method === 'DELETE') {
        if (editLocked(env, event)) return locked();
        return (await deleteDelveTask(db, event.id, taskId))
          ? json({ success: true })
          : error('Task not found', 404);
      }
      const body = await request.json().catch(() => ({}));
      // New tasks after the start would break the 15-per-row pools later boards are drawn from.
      if (method === 'POST' && editLocked(env, event)) return locked();
      if (isBulk) {
        const tasks = await bulkSaveDelveTasks(db, event.id, body?.tasks, {
          replace: body?.replace === true,
        });
        return json({ tasks }, 201);
      }
      if (isTask && editLocked(env, event)) {
        const cur = (await listDelveTasks(db, event.id)).find((t) => t.id === taskId);
        if (cur && Number(body.row_index) !== cur.row_index) return locked();
      }
      const task = await saveDelveTask(db, event.id, { ...body, id: taskId || undefined });
      return json(task, isTasks ? 201 : 200);
    }
    const { teams } = await getSeasonalTeams(db, (await resolveRosterEventId(env)).eventId);
    if (isGenerate) {
      // Once the event has started, never reshuffle a board a team may already be playing.
      return json(
        await generateDelveBoards(
          db,
          event.id,
          teams.map((t) => t.slot),
          { onlyMissing: editLocked(env, event) },
        ),
      );
    }
    const tasks = new Map((await listDelveTasks(db, event.id)).map((t) => [t.id, t]));
    const out = [];
    for (const t of teams) {
      const [board, status] = await Promise.all([
        getDelveBoard(db, event.id, t.slot),
        getDelveClaimStatus(db, event.id, t.slot),
      ]);
      const tiles = buildTiles(board, tasks, status, true);
      const done = tiles.filter((x) => x.state === 'completed');
      out.push({
        slot: t.slot,
        name: t.name ?? null,
        color: t.color ?? null,
        completed_count: done.length,
        deepest_row: done.reduce((m, x) => Math.max(m, x.row), 0),
        pending_count: tiles.reduce(
          (n, x) => n + (x.progress?.pending ?? 0) + (x.progress?.pet === 'pending' ? 1 : 0),
          0,
        ),
        tiles,
      });
    }
    return json({ teams: out, ...(await getBoardDims(db, event.id)) });
  } catch (e) {
    if (e?.status) return error(e.message, e.status);
    throw e;
  }
}

const NO_EVENT = () => error('No Delve event', 404);

/**
 * GET /clan/seasonal-event/delve/icon/:itemId — public, cached for a year. Item icons aren't secret:
 * the member board only names an item on tiles the team has opened.
 */
async function handleIconRoute(request, env, url) {
  const m =
    request.method === 'GET' &&
    url.pathname.match(/^\/clan\/seasonal-event\/delve\/icon\/(\d{1,7})$/);
  if (!m) return null;
  try {
    const icon = await getItemIcon(env, Number(m[1]));
    if (!icon) return error('Unknown item', 404);
    return new Response(icon.body, {
      headers: {
        'Content-Type': icon.type,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (e) {
    return error(`Icon unavailable: ${String(e?.message || e).slice(0, 120)}`, 502);
  }
}

/**
 * @param {Request} request
 * @param {object} env
 * @param {URL} url
 * @param {ExecutionContext} [ctx] Keeps the AI check running after the claim response.
 * @returns {Promise<Response|null>}
 */
export async function handleDelveRoutes(request, env, url, ctx) {
  const icon = await handleIconRoute(request, env, url);
  if (icon) return icon;
  const staff = await handleStaffRoutes(request, env, url);
  if (staff) return staff;
  const { method } = request;
  const isBoard = method === 'GET' && url.pathname === '/clan/seasonal-event/delve/board';
  const isTeams = method === 'GET' && url.pathname === '/clan/seasonal-event/delve/teams';
  const isClaim = method === 'POST' && url.pathname === '/clan/seasonal-event/delve/claims';
  const isOverride =
    method === 'POST' && url.pathname === '/clan/seasonal-event/delve/staff-override/complete';
  if (!isBoard && !isTeams && !isClaim && !isOverride) return null;

  const db = env.EVENT_TRACK_DB;
  const user = await getAuthUser(request, env);
  if (!user) return error('Not authenticated', 401);
  const event = await getActiveSeasonalEvent(db);
  if (!event || event.event_type !== 'delve') return NO_EVENT();
  const access = await requireSeasonalReadAccess(request, env, event);
  if (!access.allowed) return error(access.message, access.status);

  if (isTeams) {
    // The plugin's public roster needs the event key players type in; members get the same
    // names here, with no key and nothing about how far any team has got.
    const [{ teams }, mine] = await Promise.all([
      getSeasonalTeams(db, (await resolveRosterEventId(env)).eventId),
      resolveViewerTeam(env, user),
    ]);
    return json({
      teams: teams.map((t) => ({
        slot: t.slot,
        name: t.name ?? null,
        color: t.color ?? null,
        members: t.members,
      })),
      your_slot: mine?.slot ?? null,
    });
  }

  const now = Date.now();
  const team = await resolveViewerTeam(env, user);

  if (isBoard) {
    if (isDelveEnded(event, now)) return json({ state: 'ended' });
    if (!hasStarted(event)) return json({ state: 'not_started', starts_at: event.starts_at });
    if (!team) return json({ state: 'no_team' });
    const board = await getDelveBoard(db, event.id, team.slot);
    if (!board.length)
      return json({
        state: 'not_ready',
        team: { slot: team.slot, name: team.name, color: team.color },
      });
    const [tasks, status] = await Promise.all([
      listDelveTasks(db, event.id),
      getDelveClaimStatus(db, event.id, team.slot),
    ]);
    const tiles = buildTiles(board, new Map(tasks.map((t) => [t.id, t])), status);
    return json({
      state: 'live',
      ...boardDims(board),
      team: { slot: team.slot, name: team.name, color: team.color },
      completed_count: tiles.filter((t) => t.state === 'completed').length,
      pet_rows_used: [...petRowsUsed(board, status)].sort((a, b) => a - b),
      tiles,
      ...((await isDelveStaff(user, env)) ? { staff_override: true } : {}),
    });
  }

  if (isOverride) {
    if (!(await isDelveStaff(user, env))) return error('Forbidden', 403);
    return staffOverrideComplete(request, env, db, event, team, user);
  }

  // POST claims
  if (!isDelveLive(event, now)) return error('Delve is not live', 403);
  if (!team) return error('You are not on a team', 403);

  let form;
  try {
    form = await request.formData();
  } catch {
    return error('Expected multipart/form-data with a screenshot', 400);
  }
  const taskId = String(form.get('task_id') || '').trim();
  const note = String(form.get('note') || '')
    .trim()
    .slice(0, 500);
  const screenshot = form.get('screenshot');
  const usePet = ['1', 'true', 'on'].includes(String(form.get('use_pet') || '').toLowerCase());
  if (!taskId) return error('task_id is required', 400);

  const board = await getDelveBoard(db, event.id, team.slot);
  const tile = board.find((b) => b.task_id === taskId);
  if (!tile) return error('Task not found', 404);

  const [status, tasks] = await Promise.all([
    getDelveClaimStatus(db, event.id, team.slot),
    listDelveTasks(db, event.id),
  ]);
  const tasksById = new Map(tasks.map((t) => [t.id, t]));
  const required = tasksById.get(taskId)?.required_count ?? 1;
  const { approved = 0, pending = 0, petApproved = 0, petPending = 0 } = status.get(taskId) ?? {};
  if (approved >= required || petApproved) return error('Tile already complete', 409);
  if (usePet) {
    // One pet per row per team: a pending or approved pet claim anywhere in the row uses it up.
    if (petRowsUsed(board, status).has(tile.row_index))
      return error('Pet already used in this row', 409);
  } else if (approved + pending >= required || petPending) {
    return error('Tile is waiting on review', 409);
  }
  const done = completedTileKeys(board, tasksById, status);
  if (!computeUnlocked(done, boardDims(board)).has(tileKey(tile.row_index, tile.col_index)))
    return error('Tile is locked', 409);

  const screenshotError = validateScreenshot(screenshot, { requireImageType: true });
  if (screenshotError) return error(screenshotError, screenshotError.includes('8MB') ? 413 : 400);

  const title = tasksById.get(taskId)?.title || '';
  const safeName = `${crypto.randomUUID()}-${sanitizeScreenshotName(screenshot instanceof File && screenshot.name ? screenshot.name : 'claim.png')}`;
  const uploaded = await uploadSeasonalScreenshot(env, event, screenshot, safeName);
  if (!uploaded.key) return error('Screenshot upload failed, try again', 503);

  // shortcut: check-then-insert, so two claims at the same instant can pass the cap by one; the approve guard
  // refuses the extra one (Tile already complete). Upgrade to a conditional INSERT if that shows up in practice.
  const id = await insertDropInbox(db, {
    rsn: team.rsn,
    boss: `Delve row ${tile.row_index}`,
    item: usePet ? `${title} (pet)` : title,
    notes: note,
    data: { screenshot_key: uploaded.key, screenshot: Boolean(uploaded.key) },
    screenshot_url: uploaded.key,
    source: 'web',
    submitted_by: user.username ? `${user.username} (${user.discord_id})` : String(user.discord_id),
    submitted_by_discord_id: String(user.discord_id || ''),
    event_id: event.id,
    team_slot: team.slot,
    delve_task_id: taskId,
    delve_pet: usePet,
  });
  scheduleSubmissionCheck(env, ctx, id);
  return json({ id }, 201);
}
