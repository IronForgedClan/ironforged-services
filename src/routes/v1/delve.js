/**
 * GET /v1/seasonal/delve/{tasks,tasks/:id,teams,teams/:slot/tiles,events,players,items,claims}: the Delve board
 * for bots; every list but tiles (team in the path) takes `?team=<slot>`. Every team's
 * progress is visible here, which the site never shows another team, so these routes sit behind their
 * own `delve:read` scope: staff grant it only to keys whose holders may see all boards. Locked tiles
 * keep their task hidden, as on the site. Claim rows are allow-listed: no Discord ids or staff notes.
 */

import { countClaim, tileKey, tileTimeline } from '../../lib/delve.js';
import { resolveInboxScreenshotKey } from '../../lib/dropInbox.js';
import { buildTiles, listDelveTasks } from '../../lib/delveStore.js';
import { getSeasonalTeams } from '../../lib/seasonalTeams.js';
import { siteHosts } from '../../lib/siteDomain.js';
import { V1Error, pagedList, parseIsoDate } from '../../lib/v1.js';
import { json } from '../../utils/response.js';
import { visibleEvent } from './seasonal.js';
import { registerV1Route } from './index.js';

const SCOPE = 'delve:read';
const CLAIM_STATUSES = ['pending', 'approved', 'rejected'];

/** `?team=<slot>` as a number, or null when absent. */
function teamParam(url) {
  const team = url.searchParams.get('team');
  if (!team) return null;
  if (!/^\d+$/.test(team)) throw new V1Error('bad_request', 'team must be a slot number');
  return Number(team);
}

/** Case/space/underscore-insensitive grouping key for player rows. */
const rsnGroup = (rsn) =>
  String(rsn || '')
    .toLowerCase()
    .replace(/[\s_]+/g, ' ')
    .trim();

/** Tasks, teams, every team's board and its live (pending/approved) claims, in three reads. */
async function loadBoards(db, event, onlyTeam = null) {
  const [tasks, { teams }, boards, claims] = await Promise.all([
    listDelveTasks(db, event.id),
    getSeasonalTeams(db, event.id),
    db
      .prepare(
        'SELECT team_slot, row_index, col_index, task_id FROM delve_boards WHERE event_id = ? ORDER BY row_index, col_index',
      )
      .bind(event.id)
      .all(),
    db
      .prepare(
        `SELECT team_slot, delve_task_id AS task_id, delve_pet AS pet, delve_part AS part, reviewed_status AS status, rsn,
                COALESCE(reviewed_at, created_at) AS at
         FROM drop_inbox
         WHERE event_id = ? AND delve_task_id IS NOT NULL AND reviewed_status IN ('pending','approved')
         ORDER BY at, id`,
      )
      .bind(event.id)
      .all(),
  ]);
  const tasksById = new Map(tasks.map((t) => [t.id, t]));
  const shown = onlyTeam == null ? teams : teams.filter((t) => t.slot === onlyTeam);
  const teamBoards = shown.map((team) => {
    const board = boards.results.filter((b) => b.team_slot === team.slot);
    const mine = claims.results.filter((c) => c.team_slot === team.slot);
    // Same counts as getDelveClaimStatus, built from the one claims read.
    const status = new Map();
    for (const c of mine) {
      const s = status.get(c.task_id) ?? { approved: 0, pending: 0, petApproved: 0, petPending: 0 };
      status.set(c.task_id, countClaim(s, Boolean(c.pet), c.status, c.part));
    }
    const approvals = mine
      .filter((c) => c.status === 'approved')
      .map((c) => ({ task_id: c.task_id, pet: Boolean(c.pet), part: c.part, at: c.at }));
    return {
      team,
      tiles: buildTiles(board, tasksById, status),
      times: tileTimeline(board, tasksById, approvals, event.starts_at),
      pendingClaims: mine.filter((c) => c.status === 'pending').length,
      claims: mine,
    };
  });
  return { tasks, teamBoards };
}

/** Registers a list route that is empty while no event is visible. */
const delveList = (name, path, build) =>
  registerV1Route({
    path,
    scope: SCOPE,
    handler: async ({ env, url, match }) => {
      const event = await visibleEvent(env.EVENT_TRACK_DB);
      const rows = event ? await build({ env, url, match, event }) : [];
      return pagedList(rows, url, `delve-${name}`);
    },
  });

const presentTask = (t) => ({
  id: t.id,
  row: t.row_index,
  title: t.title,
  description: t.description ?? null,
  proofHint: t.proof_hint ?? null,
  requiredCount: t.required_count ?? 1,
  itemId: t.item_id ?? null,
  pieces: t.parts,
});

// With ?team, only the tasks that team can see (its unlocked tiles), as on its board.
delveList('tasks', /^\/v1\/seasonal\/delve\/tasks$/, async ({ env, url, event }) => {
  const team = teamParam(url);
  const db = env.EVENT_TRACK_DB;
  if (team == null) return (await listDelveTasks(db, event.id)).map(presentTask);
  const { tasks, teamBoards } = await loadBoards(db, event, team);
  const seen = new Set((teamBoards[0]?.tiles ?? []).filter((t) => t.task).map((t) => t.task.id));
  return tasks.filter((t) => seen.has(t.id)).map(presentTask);
});

/** One task across every team (or `?team`): where it sits, its state and times, and who cleared it first. */
registerV1Route({
  path: /^\/v1\/seasonal\/delve\/tasks\/([^/]+)$/,
  scope: SCOPE,
  handler: async ({ env, url, match }) => {
    const event = await visibleEvent(env.EVENT_TRACK_DB);
    if (!event) throw new V1Error('not_found', 'No task with that id', 404);
    const id = decodeURIComponent(match[1]);
    const { tasks, teamBoards } = await loadBoards(env.EVENT_TRACK_DB, event, teamParam(url));
    const task = tasks.find((t) => t.id === id);
    if (!task) throw new V1Error('not_found', 'No task with that id', 404);
    const teams = teamBoards.flatMap(({ team, tiles, times }) => {
      const tile = tiles.find((t) => t.task?.id === id);
      // Locked (or not on this board): the team can't see where it sits, so neither can the bot.
      if (!tile)
        return [
          {
            slot: team.slot,
            name: team.name ?? null,
            state: 'locked',
            row: null,
            col: null,
            unlockedAt: null,
            completedAt: null,
          },
        ];
      const time = times.get(tileKey(tile.row, tile.col)) ?? {};
      return [
        {
          slot: team.slot,
          name: team.name ?? null,
          state: tile.state,
          row: tile.row,
          col: tile.col,
          unlockedAt: time.unlockedAt ?? null,
          completedAt: time.completedAt ?? null,
        },
      ];
    });
    const first = teams
      .filter((t) => t.completedAt)
      .sort((a, b) => a.completedAt.localeCompare(b.completedAt))[0];
    return json({ data: { ...presentTask(task), firstCompletedBy: first?.slot ?? null, teams } });
  },
});

delveList('teams', /^\/v1\/seasonal\/delve\/teams$/, async ({ env, url, event }) => {
  const { teamBoards } = await loadBoards(env.EVENT_TRACK_DB, event, teamParam(url));
  const rows = teamBoards.map(({ team, tiles, times, pendingClaims }) => {
    const done = tiles.filter((t) => t.state === 'completed');
    const completedAt = [...times.values()].map((t) => t.completedAt).filter(Boolean);
    return {
      slot: team.slot,
      name: team.name ?? null,
      color: team.color ?? null,
      tilesCompleted: done.length,
      tilesOpen: tiles.filter((t) => t.state === 'open' || t.state === 'pending').length,
      tilesTotal: tiles.length,
      deepestRow: done.reduce((m, t) => Math.max(m, t.row), 0),
      pendingClaims,
      lastCompletedAt: completedAt.sort().at(-1) ?? null,
    };
  });
  // Most tiles first; on a tie, whoever got there first.
  return rows.sort(
    (a, b) =>
      b.tilesCompleted - a.tilesCompleted ||
      String(a.lastCompletedAt).localeCompare(String(b.lastCompletedAt)) ||
      a.slot - b.slot,
  );
});

delveList(
  'tiles',
  /^\/v1\/seasonal\/delve\/teams\/(\d+)\/tiles$/,
  async ({ env, event, match }) => {
    const [found] = (await loadBoards(env.EVENT_TRACK_DB, event, Number(match[1]))).teamBoards;
    if (!found) throw new V1Error('not_found', 'No team in that slot', 404);
    return found.tiles.map((t) => {
      const time = found.times.get(tileKey(t.row, t.col)) ?? {};
      return {
        row: t.row,
        col: t.col,
        state: t.state,
        task: t.task ? { id: t.task.id, title: t.task.title, itemId: t.task.item_id } : null,
        progress: t.progress ?? null,
        unlockedAt: time.unlockedAt ?? null,
        completedAt: time.completedAt ?? null,
      };
    });
  },
);

// Unlocks at the event start (row 1) are left out: every team gets them at once.
delveList('events', /^\/v1\/seasonal\/delve\/events$/, async ({ env, url, event }) => {
  const since = parseIsoDate(url.searchParams.get('since'), 'since');
  const { teamBoards } = await loadBoards(env.EVENT_TRACK_DB, event, teamParam(url));
  const rows = teamBoards.flatMap(({ team, tiles, times }) =>
    tiles.flatMap((t) => {
      const time = times.get(tileKey(t.row, t.col)) ?? {};
      const base = {
        teamSlot: team.slot,
        row: t.row,
        col: t.col,
        taskId: t.task?.id ?? null,
        title: t.task?.title ?? null,
      };
      return [
        time.unlockedAt &&
          time.unlockedAt !== event.starts_at && { type: 'unlocked', ...base, at: time.unlockedAt },
        time.completedAt && { type: 'completed', ...base, at: time.completedAt },
      ].filter(Boolean);
    }),
  );
  return rows
    .filter((r) => !since || r.at >= since)
    .sort(
      (a, b) =>
        b.at.localeCompare(a.at) ||
        (a.type === b.type ? 0 : a.type === 'completed' ? -1 : 1) ||
        a.teamSlot - b.teamSlot,
    );
});

delveList('players', /^\/v1\/seasonal\/delve\/players$/, async ({ env, url, event }) => {
  const { teamBoards } = await loadBoards(env.EVENT_TRACK_DB, event, teamParam(url));
  const players = new Map();
  for (const { team, tiles, claims } of teamBoards) {
    const done = new Set(tiles.filter((t) => t.state === 'completed').map((t) => t.task?.id));
    for (const c of claims) {
      const key = `${team.slot}|${rsnGroup(c.rsn)}`;
      const p = players.get(key) ?? {
        rsn: c.rsn ?? null,
        teamSlot: team.slot,
        approvedClaims: 0,
        pendingClaims: 0,
        tiles: new Set(),
        lastClaimAt: null,
      };
      if (c.status === 'approved') {
        p.approvedClaims += 1;
        if (done.has(c.task_id)) p.tiles.add(c.task_id);
      } else p.pendingClaims += 1;
      if (!p.lastClaimAt || c.at > p.lastClaimAt) p.lastClaimAt = c.at;
      players.set(key, p);
    }
  }
  return [...players.values()]
    .map(({ tiles, ...p }) => ({ ...p, tilesHelped: tiles.size }))
    .sort(
      (a, b) =>
        b.approvedClaims - a.approvedClaims ||
        b.tilesHelped - a.tilesHelped ||
        String(a.rsn).localeCompare(String(b.rsn)),
    );
});

// Approved claims counted per exact item: staff's correction, else what the AI read in the
// screenshot, else the claimed piece. null when none is known (e.g. the AI couldn't read it).
delveList('items', /^\/v1\/seasonal\/delve\/items$/, async ({ env, url, event }) => {
  const team = teamParam(url);
  const task = url.searchParams.get('task') || null;
  const { results } = await env.EVENT_TRACK_DB.prepare(
    `SELECT COALESCE(NULLIF(d.exact_item, ''), NULLIF(d.ai_item, ''), NULLIF(d.delve_part, '')) AS item,
            d.delve_task_id AS task_id, t.title
     FROM drop_inbox d LEFT JOIN delve_tasks t ON t.id = d.delve_task_id
     WHERE d.event_id = ? AND d.delve_task_id IS NOT NULL AND d.reviewed_status = 'approved'
       AND (? IS NULL OR d.team_slot = ?) AND (? IS NULL OR d.delve_task_id = ?)`,
  )
    .bind(event.id, team, team, task, task)
    .all();
  const items = new Map();
  for (const r of results) {
    const key = r.item == null ? null : r.item.trim().toLowerCase();
    const it = items.get(key) ?? { item: r.item?.trim() ?? null, count: 0, tasks: new Map() };
    it.count += 1;
    const tk = it.tasks.get(r.task_id) ?? { id: r.task_id, title: r.title ?? null, count: 0 };
    tk.count += 1;
    it.tasks.set(r.task_id, tk);
    items.set(key, it);
  }
  return [...items.values()]
    .map((it) => ({ ...it, tasks: [...it.tasks.values()].sort((a, b) => b.count - a.count) }))
    .sort(
      (a, b) =>
        b.count - a.count ||
        (a.item == null) - (b.item == null) ||
        String(a.item).localeCompare(String(b.item)),
    );
});

delveList('claims', /^\/v1\/seasonal\/delve\/claims$/, async ({ env, url, event }) => {
  // Default to 90 days so a page request never scans the whole inbox, as /v1/seasonal/drops does.
  const since =
    parseIsoDate(url.searchParams.get('since'), 'since') ??
    new Date(Date.now() - 90 * 86_400_000).toISOString();
  const status = url.searchParams.get('status');
  if (status && !CLAIM_STATUSES.includes(status))
    throw new V1Error('bad_request', `status must be one of ${CLAIM_STATUSES.join(', ')}`);
  const team = teamParam(url);
  const { results } = await env.EVENT_TRACK_DB.prepare(
    `SELECT d.id, d.team_slot, d.delve_task_id, t.title, d.delve_part, d.delve_pet, d.rsn, d.reviewed_status,
            d.created_at, d.reviewed_at, d.screenshot_url, d.data_json
     FROM drop_inbox d LEFT JOIN delve_tasks t ON t.id = d.delve_task_id
     WHERE d.event_id = ? AND d.delve_task_id IS NOT NULL AND d.created_at >= ?
       AND d.reviewed_status IN ('pending','approved','rejected')
       AND (? IS NULL OR d.reviewed_status = ?) AND (? IS NULL OR d.team_slot = ?)
     ORDER BY d.created_at DESC, d.id DESC`,
  )
    .bind(event.id, since, status, status, team, team)
    .all();
  const origin = `https://${siteHosts(env).api}`;
  return results.map((r) => {
    const image = r.reviewed_status === 'approved' && resolveInboxScreenshotKey(r);
    return {
      id: r.id,
      teamSlot: r.team_slot,
      taskId: r.delve_task_id,
      title: r.title ?? null,
      piece: r.delve_part ?? null,
      pet: Boolean(r.delve_pet),
      rsn: r.rsn ?? null,
      status: r.reviewed_status,
      submittedAt: r.created_at,
      reviewedAt: r.reviewed_status === 'pending' ? null : (r.reviewed_at ?? null),
      // Only approved proof is shared, as on /v1/seasonal/drops.
      screenshotUrl: image ? `${origin}/media/${image}` : null,
    };
  });
});
