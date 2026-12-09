/**
 * GET /v1/metrics/summary?range= and GET /v1/status: site and API usage totals and a service
 * status board, reduced to allow-listed fields (lib/v1Metrics.js). Both read the staff dashboard's
 * caches through lib/devopsData.js, so a cache hit costs no Cloudflare API calls.
 */

import { getHealthBoard, getSiteMetrics } from '../../lib/devopsData.js';
import { metricsConfigError } from '../../lib/adminOps.js';
import { getPluginEventsFeed } from '../../lib/pluginEvents.js';
import { METRIC_RANGES } from '../../lib/siteMetrics.js';
import { V1Error } from '../../lib/v1.js';
import { shapeStatus, shapeSummary } from '../../lib/v1Metrics.js';
import { json } from '../../utils/response.js';
import { registerV1Route } from './index.js';
import { visibleEvent } from './seasonal.js';

registerV1Route({
  path: /^\/v1\/metrics\/summary$/,
  scope: 'metrics:read',
  handler: async ({ env, url }) => {
    const range = url.searchParams.get('range') || '7d';
    if (!(range in METRIC_RANGES)) throw new V1Error('bad_request', 'range must be 24h, 7d or 30d');
    if (metricsConfigError(env))
      throw new V1Error('upstream_unavailable', 'Metrics unavailable', 502);

    const target = env.ENVIRONMENT === 'production' ? 'prod' : 'staging';
    const sinceMs = Date.now() - METRIC_RANGES[range] * 864e5;
    const since = new Date(sinceMs).toISOString();
    // seasonalDrops and eventsThisRange are nullable (null = source failed, not zero): Task 7's
    // OpenAPI schema must mark them nullable. Only the metrics load failing fails the request.
    const optional = (label, work) =>
      work.catch((err) => {
        console.error(`v1 metrics summary: ${label} failed:`, err);
        return null;
      });
    const [{ data }, seasonalDrops, eventsThisRange] = await Promise.all([
      getSiteMetrics(env, { range, target }),
      optional(
        'drops',
        // Same visibility rule as /v1/seasonal/drops: a hidden event's drops are not counted.
        visibleEvent(env.EVENT_TRACK_DB).then(async (event) => {
          if (!event) return 0;
          const r = await env.EVENT_TRACK_DB.prepare(
            `SELECT COUNT(*) AS n FROM drop_inbox WHERE reviewed_status = 'approved' AND event_id = ? AND created_at >= ?`,
          )
            .bind(event.id, since)
            .first();
          return Number(r?.n) || 0;
        }),
      ),
      optional(
        'events',
        getPluginEventsFeed(env).then((feed) => {
          // startAt is ISO UTC, so string comparison orders correctly.
          const now = new Date().toISOString();
          return feed.data.events.filter((e) => e.startAt >= since && e.startAt <= now).length;
        }),
      ),
    ]);
    return json(shapeSummary(range, data, { seasonalDrops, eventsThisRange }));
  },
});

registerV1Route({
  path: /^\/v1\/status$/,
  scope: 'metrics:read',
  handler: async ({ env, url }) => json(shapeStatus((await getHealthBoard(env, url.origin)).board)),
});
