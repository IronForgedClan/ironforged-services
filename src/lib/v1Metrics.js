/**
 * Bot API shaping (routes/v1/metrics.js): the staff metrics payload and health board reduced to a
 * handful of allow-listed numbers and status rows. Nothing here carries hosts, URLs or latency.
 */

const sum = (rows, pick = (r) => r.n) =>
  (rows || []).reduce((a, r) => a + (Number(pick(r)) || 0), 0);

/**
 * @param {string} range 24h | 7d | 30d
 * @param {Record<string, any>} metrics loadSiteMetrics payload
 * @param {{ seasonalDrops: number | null, eventsThisRange: number | null }} counts null when its source failed
 */
export function shapeSummary(range, metrics, counts) {
  // Same sources as the staff KPIs: AE per-bucket request series, zone rows for traffic, and the
  // AE route/status rows for /plugins (the 15-row `routes` list is top-N and would undercount).
  const apiRequests = sum(metrics.requests);
  const errors = sum((metrics.requests || []).filter((r) => r.bucket === '5xx'));
  return {
    range,
    visitors: sum(metrics.site, (r) => r.uniques),
    pageViews: sum(metrics.site, (r) => r.pageViews),
    apiRequests,
    apiErrorRate: apiRequests ? errors / apiRequests : 0,
    // Reads routeStatus, capped at 5000 rows (oldest dropped first), so long ranges can undercount.
    pluginRequests: sum(
      (metrics.routeStatus || []).filter((r) => String(r.route).startsWith('/plugins')),
    ),
    seasonalDrops: counts.seasonalDrops,
    eventsThisRange: counts.eventsThisRange,
  };
}

/**
 * Site rows are labelled with their hostname on the staff board; the bot sees the environment.
 *
 * @param {{ checkedAt: string, rows: Array<Record<string, any>> }} board
 */
export function shapeStatus(board) {
  return {
    checkedAt: board.checkedAt,
    rows: board.rows.map((r) => ({
      label: r.group === 'site' ? `Site (${r.env})` : r.label,
      status: r.status,
      version: r.version ?? null,
    })),
  };
}
