/**
 * GET /v1/activity?since=&types=: the RuneProfile clan feed as last snapshotted by
 * lib/activitySnapshot.js, newest first. Reads only clan_activity; fields are allow-listed.
 */

import { ACTIVITY_TYPES } from '../../lib/runeprofile/index.js';
import { V1Error, pagedList, parseIsoDate } from '../../lib/v1.js';
import { registerV1Route } from './index.js';

registerV1Route({
  path: /^\/v1\/activity$/,
  scope: 'activity:read',
  handler: async ({ env, url }) => {
    const since = parseIsoDate(url.searchParams.get('since'), 'since');
    const raw = url.searchParams.get('types');
    const types = raw ? raw.split(',').map((t) => t.trim()) : [];
    const bad = types.find((t) => !ACTIVITY_TYPES.includes(t));
    if (bad) throw new V1Error('bad_request', `Unknown activity type: ${bad}`);

    const where = [];
    const args = [];
    if (since) (where.push('occurred_at >= ?'), args.push(since));
    if (types.length)
      (where.push(`type IN (${types.map(() => '?').join(',')})`), args.push(...types));
    const { results } = await env.EVENT_TRACK_DB.prepare(
      `SELECT type, rsn, occurred_at, payload_json FROM clan_activity
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY occurred_at DESC, id`,
    )
      .bind(...args)
      .all();
    return pagedList(
      results.map((r) => ({
        type: r.type,
        rsn: r.rsn,
        occurredAt: r.occurred_at,
        data: JSON.parse(r.payload_json),
      })),
      url,
      'activity',
    );
  },
});
