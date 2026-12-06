/**
 * Cursor pagination over RuneProfile list endpoints; collectClanActivities pages the clan feed
 * for routes/osrs.js and lib/forgeHeatSync.js.
 */

/**
 * @param {(cursor: string|undefined) => Promise<{ [key: string]: any }>} fetchPage
 * @param {'members'|'activities'} listKey
 * @param {{ maxPages?: number }} [opts]
 */
async function* paginate(fetchPage, listKey, { maxPages = Infinity } = {}) {
  let cursor;
  let pages = 0;
  while (pages++ < maxPages) {
    const res = await fetchPage(cursor);
    for (const item of res?.[listKey] ?? []) yield item;
    if (!res?.hasMore || !res?.nextCursor) return;
    if (res.nextCursor === cursor) return;
    cursor = res.nextCursor;
  }
}

/**
 * Collect up to `limit` items from an async iterator.
 *
 * @template T
 * @param {AsyncIterable<T>} iter
 * @param {number} [limit]
 * @returns {Promise<T[]>}
 */
async function collect(iter, limit = Infinity) {
  const out = [];
  for await (const item of iter) {
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Fetch a clan activity feed until `limit` items are gathered (or pages exhaust).
 *
 * @param {{ clans: { activities: Function } }} rp
 * @param {string} clanName
 * @param {{
 *   limit?: number,
 *   maxPages?: number,
 *   activityTypes?: string|string[],
 *   from?: string,
 *   to?: string,
 * }} [opts]
 */
export async function collectClanActivities(rp, clanName, opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 40, 1), 200);
  const maxPages = Math.min(Math.max(Number(opts.maxPages) || 6, 1), 20);
  const pageLimit = 50;
  const activityTypes = Array.isArray(opts.activityTypes)
    ? opts.activityTypes.join(',')
    : opts.activityTypes;

  const baseQuery = {
    limit: pageLimit,
    ...(activityTypes ? { activityTypes } : {}),
    ...(opts.from ? { from: opts.from } : {}),
    ...(opts.to ? { to: opts.to } : {}),
  };

  const activities = await collect(
    paginate(
      (cursor) =>
        rp.clans.activities(clanName, {
          ...baseQuery,
          ...(cursor ? { cursor, direction: 'next' } : {}),
        }),
      'activities',
      { maxPages },
    ),
    limit,
  );

  return {
    clan: clanName,
    limit,
    count: activities.length,
    activities,
    truncated: activities.length >= limit,
  };
}
