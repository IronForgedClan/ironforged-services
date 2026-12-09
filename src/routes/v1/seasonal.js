/**
 * GET /v1/seasonal/{current,teams,signups,standings,drops}: the active seasonal event, its
 * published teams and sign-ups, per-team approved-drop counts and the approved drop feed.
 * Rows are allow-listed field by field: sign-up and drop rows carry Discord ids.
 */

import { presentDropInboxRow } from '../../lib/dropInbox.js';
import {
  buildTiles,
  getBoardDims,
  getDelveBoard,
  getDelveClaimStatus,
  listDelveTasks,
} from '../../lib/delveStore.js';
import { getSeasonalTeams } from '../../lib/seasonalTeams.js';
import { siteHosts } from '../../lib/siteDomain.js';
import { pagedList, parseIsoDate } from '../../lib/v1.js';
import { json } from '../../utils/response.js';
import { getActiveSeasonalEvent } from '../clan/seasonalEvent.js';
import { registerV1Route } from './index.js';

/** The event the site shows; admiral-only events are staff-private, so the bot sees none. */
export async function visibleEvent(db) {
  const event = await getActiveSeasonalEvent(db);
  const scope = String(event?.seasonal_visibility_scope || '')
    .trim()
    .toLowerCase();
  return event && scope !== 'admiral' ? event : null;
}

/** Registers a list route that is empty while no event is visible. */
const eventList = (name, build) =>
  registerV1Route({
    path: new RegExp(`^/v1/seasonal/${name}$`),
    scope: 'seasonal:read',
    handler: async ({ env, url }) => {
      const event = await visibleEvent(env.EVENT_TRACK_DB);
      return pagedList(
        event ? await build(env.EVENT_TRACK_DB, event) : [],
        url,
        `seasonal-${name}`,
      );
    },
  });

registerV1Route({
  path: /^\/v1\/seasonal\/current$/,
  scope: 'seasonal:read',
  handler: async ({ env }) => {
    const e = await visibleEvent(env.EVENT_TRACK_DB);
    return json({
      data: e && {
        id: e.id,
        name: e.name,
        status: e.status,
        eventType: e.event_type ?? null,
        startsAt: e.starts_at,
        endsAt: e.ends_at,
        signupsOpenAt: e.signups_open_at ?? null,
        signupsCloseAt: e.signups_close_at ?? null,
      },
    });
  },
});

eventList('teams', async (db, event) => {
  const { teams } = await getSeasonalTeams(db, event.id);
  return teams.map((t) => ({
    slot: t.slot,
    name: t.name ?? null,
    color: t.color ?? null,
    members: t.members,
  }));
});

eventList('signups', async (db, event) => {
  const { results } = await db
    .prepare(
      `SELECT s.rsn, s.created_at, m.group_id,
              (SELECT l.rsn FROM seasonal_signup_members l WHERE l.group_id = m.group_id AND l.state = 'leader') AS leader
       FROM seasonal_signups s
       LEFT JOIN seasonal_signup_members m
         ON m.event_id = s.event_id AND m.rsn_key = s.rsn_key AND m.state IN ('leader','accepted')
       WHERE s.event_id = ? ORDER BY s.created_at, s.rsn`,
    )
    .bind(event.id)
    .all();
  return results.map((r) => ({
    rsn: r.rsn,
    signedUpAt: r.created_at,
    group: r.group_id ? { id: r.group_id, leader: r.leader } : null,
  }));
});

// Board progress comes from the Delve helpers the staff board uses. A non-Delve event has no boards,
// so its teams report 0 tiles and only approvedDrops (the per-team approved count) carries signal.
// Pending claims and tile contents are deliberately not exposed.
eventList('standings', async (db, event) => {
  const [{ teams }, tasks, dims, counts] = await Promise.all([
    getSeasonalTeams(db, event.id),
    listDelveTasks(db, event.id).then((rows) => new Map(rows.map((t) => [t.id, t]))),
    getBoardDims(db, event.id),
    db
      .prepare(
        `SELECT team_slot, COUNT(*) AS n FROM drop_inbox WHERE event_id = ? AND reviewed_status = 'approved' AND team_slot IS NOT NULL GROUP BY team_slot`,
      )
      .bind(event.id)
      .all(),
  ]);
  const approved = new Map(counts.results.map((r) => [r.team_slot, r.n]));
  const out = [];
  for (const t of teams) {
    const [board, status] = await Promise.all([
      getDelveBoard(db, event.id, t.slot),
      getDelveClaimStatus(db, event.id, t.slot),
    ]);
    const done = buildTiles(board, tasks, status, false).filter((x) => x.state === 'completed');
    out.push({
      slot: t.slot,
      name: t.name ?? null,
      color: t.color ?? null,
      completedTiles: done.length,
      deepestRow: done.reduce((m, x) => Math.max(m, x.row), 0),
      totalTiles: board.length ? dims.rows * dims.cols : 0,
      approvedDrops: approved.get(t.slot) ?? 0,
    });
  }
  return out.sort((a, b) => b.completedTiles - a.completedTiles || b.deepestRow - a.deepestRow);
});

registerV1Route({
  path: /^\/v1\/seasonal\/drops$/,
  scope: 'seasonal:read',
  handler: async ({ env, url }) => {
    // Default to 90 days so a page request never scans the whole inbox.
    const since =
      parseIsoDate(url.searchParams.get('since'), 'since') ??
      new Date(Date.now() - 90 * 86_400_000).toISOString();
    const event = await visibleEvent(env.EVENT_TRACK_DB);
    if (!event) return pagedList([], url, 'seasonal-drops');
    const { results } = await env.EVENT_TRACK_DB.prepare(
      `SELECT id, rsn, boss, item, data_json, screenshot_url, team_slot, created_at FROM drop_inbox
       WHERE reviewed_status = 'approved' AND event_id = ? AND created_at >= ? ORDER BY created_at DESC, id`,
    )
      .bind(event.id, since)
      .all();
    const origin = `https://${siteHosts(env).api}`;
    const drops = results.map((row) => {
      const d = presentDropInboxRow(row);
      return {
        id: d.id,
        rsn: d.rsn,
        boss: d.boss,
        item: d.item_name,
        teamSlot: d.team_slot,
        at: d.created_at,
        screenshotUrl: d.screenshot_key ? `${origin}/media/${d.screenshot_key}` : null,
      };
    });
    return pagedList(drops, url, 'seasonal-drops');
  },
});
