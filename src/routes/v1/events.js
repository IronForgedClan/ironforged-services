/** GET /v1/events?from&to: clan events from the sesh feed, filtered by start time. */

import { getPluginEventsFeed } from '../../lib/pluginEvents.js';
import { V1Error, pagedList, parseIsoDate } from '../../lib/v1.js';
import { registerV1Route } from './index.js';

registerV1Route({
  path: /^\/v1\/events$/,
  scope: 'events:read',
  handler: async ({ env, url }) => {
    const from = parseIsoDate(url.searchParams.get('from'), 'from');
    const rawTo = url.searchParams.get('to');
    // A bare date includes that whole day.
    const to = parseIsoDate(
      /^\d{4}-\d{2}-\d{2}$/.test(rawTo ?? '') ? `${rawTo}T23:59:59.999Z` : rawTo,
      'to',
    );
    if (from && to && from > to) throw new V1Error('bad_request', 'from must not be after to');
    const { data } = await getPluginEventsFeed(env);
    // startAt is ISO UTC, so string comparison orders correctly; events without one never match a bound.
    const events = data.events.filter(
      (e) => (!from || e.startAt >= from) && (!to || (e.startAt && e.startAt <= to)),
    );
    return pagedList(events, url, 'events');
  },
});
