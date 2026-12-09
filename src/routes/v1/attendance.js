/** GET /v1/attendance/events and /v1/attendance/members/{rsn}: read-only views of the attendance table. */

import { V1Error, pagedList, parseIsoDate } from '../../lib/v1.js';
import { json } from '../../utils/response.js';
import { registerV1Route } from './index.js';

registerV1Route({
  path: /^\/v1\/attendance\/events$/,
  scope: 'attendance:read',
  handler: async ({ env, url }) => {
    // Default to 90 days so a page request never scans the whole history.
    const since =
      parseIsoDate(url.searchParams.get('since'), 'since') ??
      new Date(Date.now() - 90 * 86_400_000).toISOString();
    // Dates are stored as YYYY-MM-DD, so compare on the day.
    const { results } = await env.ATTENDANCE_DB.prepare(
      'SELECT name, event, date, host FROM attendance WHERE date >= ? ORDER BY date, event, host, name',
    )
      .bind(since.slice(0, 10))
      .all();
    // One attendance row per member per event: group by (date, event, host).
    const events = new Map();
    for (const r of results) {
      const k = JSON.stringify([r.date, r.event, r.host]);
      if (!events.has(k)) {
        events.set(k, { name: r.event, date: r.date, host: r.host, attendees: [] });
      }
      events.get(k).attendees.push(r.name);
    }
    return pagedList([...events.values()], url, 'attendance-events');
  },
});

registerV1Route({
  path: /^\/v1\/attendance\/members\/([^/]+)$/,
  scope: 'attendance:read',
  handler: async ({ env, match }) => {
    let rsn;
    try {
      rsn = decodeURIComponent(match[1]);
    } catch {
      throw new V1Error('bad_request', 'Invalid rsn');
    }
    const row = await env.ATTENDANCE_DB.prepare(
      'SELECT MIN(name) AS rsn, COUNT(*) AS count, MAX(date) AS lastAttended FROM attendance WHERE LOWER(name) = LOWER(?)',
    )
      .bind(rsn)
      .first();
    if (!row?.count) throw new V1Error('not_found', 'No attendance for that RSN', 404);
    return json({ rsn: row.rsn, count: row.count, lastAttended: row.lastAttended });
  },
});
