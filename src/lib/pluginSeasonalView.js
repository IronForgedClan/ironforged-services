/**
 * `GET /plugins/seasonal/view` body: the current seasonal event as display pieces for the RuneLite
 * plugin. Delve only for now; other event types get the event card with no pieces.
 * Locked tiles carry no task text (buildTiles strips it).
 */
import { getActiveSeasonalEvent } from '../routes/clan/seasonalEvent.js';
import {
  buildTiles,
  findTeamByRsn,
  getDelveBoard,
  getDelveClaimStatus,
  listDelveTasks,
} from './delveStore.js';

const style = (border, fill, mark) => ({ border, fill, mark, text: '#ffffffff' });
const LOCKED = style('#3a2a24ff', '#00000066', null);

const DELVE_STYLES = {
  default: LOCKED,
  locked: LOCKED,
  open: style('#fbbf24ff', '#fbbf2426', null),
  pending: style('#38bdf8b3', '#38bdf826', '…'),
  completed: style('#10b981ff', '#10b9814d', '✓'),
};

const MESSAGES = {
  upcoming: "The event hasn't started yet.",
  ended: 'The event has ended.',
  noBoard: "Your team's board isn't ready yet.",
  noTeam: "You're not on a team for this event.",
};

const TILE_TOTAL = 135;

/** @returns {'upcoming'|'live'|'ended'} */
function eventStatus(row, nowMs) {
  const rowStatus = String(row.status || '').toLowerCase();
  if (rowStatus === 'draft' || nowMs < Date.parse(row.starts_at)) return 'upcoming';
  if (['ended', 'complete', 'completed'].includes(rowStatus) || nowMs >= Date.parse(row.ends_at))
    return 'ended';
  return 'live';
}

/** @param {object} env @param {string} rsn @param {{nowMs:number, webUrl:string}} opts */
export async function buildPluginSeasonalView(env, rsn, { nowMs, webUrl }) {
  const out = {
    ok: true,
    event: null,
    team: null,
    summary: [],
    message: null,
    web_url: webUrl,
    pieces: [],
  };
  const db = env.EVENT_TRACK_DB;
  const row = await getActiveSeasonalEvent(db);
  if (
    !row ||
    String(row.seasonal_visibility_scope || '')
      .trim()
      .toLowerCase() === 'admiral'
  )
    return out;

  const status = eventStatus(row, nowMs);
  out.event = {
    id: row.id,
    name: row.name,
    status,
    starts_at: row.starts_at,
    ends_at: row.ends_at,
  };
  out.team = rsn ? await findTeamByRsn(env, rsn) : null;
  if (!out.team) {
    out.message = MESSAGES.noTeam;
    return out;
  }
  if (row.event_type !== 'delve') return out;
  if (status !== 'live') {
    out.message = MESSAGES[status];
    return out;
  }

  const board = await getDelveBoard(db, row.id, out.team.slot);
  if (!board.length) {
    out.message = MESSAGES.noBoard;
    return out;
  }
  const [tasks, claims] = await Promise.all([
    listDelveTasks(db, row.id),
    getDelveClaimStatus(db, row.id, out.team.slot),
  ]);
  const tiles = buildTiles(board, new Map(tasks.map((t) => [t.id, t])), claims);
  const done = tiles.filter((t) => t.state === 'completed').length;
  const cells = tiles.map((t) => {
    const cell = { row: t.row, col: t.col, state: t.state };
    if (!t.task) return cell;
    cell.tooltip = t.task.title;
    if (t.state === 'open')
      cell.detail = { title: t.task.title, body: t.task.description, hint: t.task.proof_hint };
    if (t.progress.required > 1 && t.state !== 'completed')
      cell.label = `${t.progress.approved}/${t.progress.required}`;
    return cell;
  });
  out.summary = [{ label: 'Tiles', value: `${done} / ${TILE_TOTAL}` }];
  out.pieces = [
    {
      type: 'header',
      swatch: out.team.color,
      title: out.team.name ?? `Team ${out.team.slot}`,
      right: `${done} / ${TILE_TOTAL} tiles`,
    },
    { type: 'grid', rows: 9, cols: 15, cell_size: 44, gap: 4, styles: DELVE_STYLES, cells },
  ];
  return out;
}
