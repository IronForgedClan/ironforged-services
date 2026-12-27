/**
 * GET /v1/seasonal/delve/{tasks,teams,teams/:slot/tiles,claims}: the Delve board for bots. Every team's
 * progress is visible here, which the site never shows another team, so these routes sit behind their
 * own `delve:read` scope: staff grant it only to keys whose holders may see all boards. Locked tiles
 * keep their task hidden, as on the site. Claim rows are allow-listed: no Discord ids or staff notes.
 */

import { tileKey, tileTimeline } from '../../lib/delve.js';
import { resolveInboxScreenshotKey } from '../../lib/dropInbox.js';
import { buildTiles, listDelveTasks } from '../../lib/delveStore.js';
import { getSeasonalTeams } from '../../lib/seasonalTeams.js';
import { siteHosts } from '../../lib/siteDomain.js';
import { V1Error, pagedList, parseIsoDate } from '../../lib/v1.js';
import { visibleEvent } from './seasonal.js';
import { registerV1Route } from './index.js';

const SCOPE = 'delve:read';
const CLAIM_STATUSES = ['pending', 'approved', 'rejected'];

/** Tasks, teams, every team's board and its live (pending/approved) claims, in three reads. */
async function loadBoards(db, event) {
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
        `SELECT team_slot, delve_task_id AS task_id, delve_pet AS pet, reviewed_status AS status,
                COALESCE(reviewed_at, created_at) AS at
         FROM drop_inbox
         WHERE event_id = ? AND delve_task_id IS NOT NULL AND reviewed_status IN ('pending','approved')
         ORDER BY at, id`,
      )
      .bind(event.id)
      .all(),
  ]);
  const tasksById = new Map(tasks.map((t) => [t.id, t]));
  const requiredByTask = new Map(tasks.map((t) => [t.id, t.required_count ?? 1]));
  const teamBoards = teams.map((team) => {
    const board = boards.results.filter((b) => b.team_slot === team.slot);
    const mine = claims.results.filter((c) => c.team_slot === team.slot);
    // Same counts as getDelveClaimStatus, built from the one claims read.
    const status = new Map();
    for (const c of mine) {
      const s = status.get(c.task_id) ?? { approved: 0, pending: 0, petApproved: 0, petPending: 0 };
      s[c.pet ? (c.status === 'approved' ? 'petApproved' : 'petPending') : c.status] += 1;
      status.set(c.task_id, s);
    }
    const approvals = mine
      .filter((c) => c.status === 'approved')
      .map((c) => ({ task_id: c.task_id, pet: Boolean(c.pet), at: c.at }));
    return {
      team,
      tiles: buildTiles(board, tasksById, status),
      times: tileTimeline(board, requiredByTask, approvals, event.starts_at),
      pendingClaims: mine.filter((c) => c.status === 'pending').length,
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

delveList('tasks', /^\/v1\/seasonal\/delve\/tasks$/, async ({ env, event }) =>
  (await listDelveTasks(env.EVENT_TRACK_DB, event.id)).map((t) => ({
    id: t.id,
    row: t.row_index,
    title: t.title,
    description: t.description ?? null,
    proofHint: t.proof_hint ?? null,
    requiredCount: t.required_count ?? 1,
    itemId: t.item_id ?? null,
    pieces: t.parts,
  })),
);

delveList('teams', /^\/v1\/seasonal\/delve\/teams$/, async ({ env, event }) => {
  const { teamBoards } = await loadBoards(env.EVENT_TRACK_DB, event);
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
    const { teamBoards } = await loadBoards(env.EVENT_TRACK_DB, event);
    const found = teamBoards.find((b) => b.team.slot === Number(match[1]));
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

delveList('claims', /^\/v1\/seasonal\/delve\/claims$/, async ({ env, url, event }) => {
  // Default to 90 days so a page request never scans the whole inbox, as /v1/seasonal/drops does.
  const since =
    parseIsoDate(url.searchParams.get('since'), 'since') ??
    new Date(Date.now() - 90 * 86_400_000).toISOString();
  const status = url.searchParams.get('status');
  if (status && !CLAIM_STATUSES.includes(status))
    throw new V1Error('bad_request', `status must be one of ${CLAIM_STATUSES.join(', ')}`);
  const team = url.searchParams.get('team');
  if (team && !/^\d+$/.test(team)) throw new V1Error('bad_request', 'team must be a slot number');
  const { results } = await env.EVENT_TRACK_DB.prepare(
    `SELECT d.id, d.team_slot, d.delve_task_id, t.title, d.delve_part, d.delve_pet, d.rsn, d.reviewed_status,
            d.created_at, d.reviewed_at, d.screenshot_url, d.data_json
     FROM drop_inbox d LEFT JOIN delve_tasks t ON t.id = d.delve_task_id
     WHERE d.event_id = ? AND d.delve_task_id IS NOT NULL AND d.created_at >= ?
       AND d.reviewed_status IN ('pending','approved','rejected')
       AND (? IS NULL OR d.reviewed_status = ?) AND (? IS NULL OR d.team_slot = ?)
     ORDER BY d.created_at DESC, d.id DESC`,
  )
    .bind(event.id, since, status, status, team && Number(team), team && Number(team))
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
