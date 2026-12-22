/**
 * GET /v1/seasonal/{current,teams,signups,drops}: the active seasonal event, its published teams and
 * sign-ups, and the approved drop feed. Rows are allow-listed field by field: sign-up and drop rows
 * carry Discord ids. Nothing here reveals a team's progress: teams only see their own board, on the site.
 */

import { presentDropInboxRow } from '../../lib/dropInbox.js';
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
      `SELECT id, rsn, boss, item, data_json, screenshot_url, created_at FROM drop_inbox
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
        at: d.created_at,
        screenshotUrl: d.screenshot_key ? `${origin}/media/${d.screenshot_key}` : null,
      };
    });
    return pagedList(drops, url, 'seasonal-drops');
  },
});
