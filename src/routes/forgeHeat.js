/**
 * GET /forge-heat — the latest stored Forge Heat row.
 *
 * Never calculates on request; the daily cron writes the row and this reads
 * it. Five minutes of caching is plenty for a number that moves once a day.
 */

import {
  REFRESH_INTERVAL_MS,
  readLatestForgeHeat,
  runForgeHeatCron,
} from '../lib/forgeHeatSync.js';

/** One run in flight per isolate, so a burst of loads triggers one. */
let seeding = null;

export async function handleForgeHeatRoutes(request, env, ctx) {
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.pathname !== '/forge-heat') return null;

  const db = env.EVENT_TRACK_DB;
  const data = db ? await readLatestForgeHeat(db) : null;

  // Staging runs no cron triggers, so without this the reading would be
  // seeded once and then frozen. Refresh behind the response when the stored
  // row is past its refresh interval; the caller still gets the stored value immediately.
  if (data && db && ctx && !seeding) {
    const writtenAt = Date.parse(data.updatedAt ?? '');
    const stale = !Number.isFinite(writtenAt) || Date.now() - writtenAt >= REFRESH_INTERVAL_MS;
    if (stale) {
      seeding = runForgeHeatCron(env)
        .catch((error) => console.error('forge-heat: refresh failed', error?.message ?? error))
        .finally(() => {
          seeding = null;
        });
      ctx.waitUntil(seeding);
    }
  }

  if (!data) {
    // Staging deliberately runs no cron triggers, so without this the table
    // stays empty forever and the orb never shows a number. Seed it in the
    // background on a completely empty table and answer the next request
    // from storage — the endpoint still never computes for the caller.
    if (db && ctx && !seeding) {
      seeding = runForgeHeatCron(env)
        .catch((error) => console.error('forge-heat: seed failed', error?.message ?? error))
        .finally(() => {
          seeding = null;
        });
      ctx.waitUntil(seeding);
    }

    return new Response(JSON.stringify({ error: 'no reading yet' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  return new Response(JSON.stringify(data), {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=300',
    },
  });
}
