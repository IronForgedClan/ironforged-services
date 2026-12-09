/**
 * GET /v1/seasonal/{current,teams,signups,standings,drops}: the active seasonal event, its
 * published teams and sign-ups, per-team approved-drop counts and the approved drop feed.
 * Rows are allow-listed field by field: sign-up and drop rows carry Discord ids.
 */

import { presentDropInboxRow } from '../../lib/dropInbox.js';
import { getSeasonalTeams } from '../../lib/seasonalTeams.js';
import { siteHosts } from '../../lib/siteDomain.js';
import { pagedList, parseIsoDate } from '../../lib/v1.js';
import { json } from '../../utils/response.js';
import { getActiveSeasonalEvent } from '../clan/seasonalEvent.js';
import { registerV1Route } from './index.js';

/** The event the site shows; admiral-only events are staff-private, so the bot sees none. */
async function visibleEvent(db) {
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

// Standing = approved drops claimed for the team (team_slot is set on Delve claims).
eventList('standings', async (db, event) => {
  const { results } = await db
    .prepare(
      `SELECT t.slot, t.name, t.color,
              (SELECT COUNT(*) FROM drop_inbox d WHERE d.event_id = t.event_id AND d.team_slot = t.slot AND d.reviewed_status = 'approved') AS n
       FROM seasonal_teams t WHERE t.event_id = ? ORDER BY n DESC, t.slot`,
    )
    .bind(event.id)
    .all();
  return results.map((r) => ({
    slot: r.slot,
    name: r.name ?? null,
    color: r.color ?? null,
    approvedDrops: r.n,
  }));
});

registerV1Route({
  path: /^\/v1\/seasonal\/drops$/,
  scope: 'seasonal:read',
  handler: async ({ env, url }) => {
    // Default to 90 days so a page request never scans the whole inbox.
    const since =
      parseIsoDate(url.searchParams.get('since'), 'since') ??
      new Date(Date.now() - 90 * 86_400_000).toISOString();
    const { results } = await env.EVENT_TRACK_DB.prepare(
      `SELECT * FROM drop_inbox WHERE reviewed_status = 'approved' AND created_at >= ? ORDER BY created_at DESC, id`,
    )
      .bind(since)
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
