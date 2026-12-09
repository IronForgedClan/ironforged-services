/** GET /v1/events?from&to: clan events from the sesh feed, filtered by start time. */

import { getPluginEventsFeed } from '../../lib/pluginEvents.js';
import { pagedList, parseIsoDate } from '../../lib/v1.js';
import { registerV1Route } from './index.js';

registerV1Route({
  path: /^\/v1\/events$/,
  scope: 'events:read',
  handler: async ({ env, url }) => {
    const from = parseIsoDate(url.searchParams.get('from'), 'from');
    const to = parseIsoDate(url.searchParams.get('to'), 'to');
    const { data } = await getPluginEventsFeed(env);
    // startAt is ISO UTC, so string comparison orders correctly; events without one never match a bound.
    const events = data.events.filter(
      (e) => (!from || e.startAt >= from) && (!to || (e.startAt && e.startAt <= to)),
    );
    return pagedList(events, url, 'events');
  },
});
