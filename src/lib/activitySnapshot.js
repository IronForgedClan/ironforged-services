/**
 * RuneProfile clan-feed snapshot for GET /v1/activity. One request per 15 minutes (96 a day),
 * never retried: the stamp is written before the call, so a 429 or failure waits for the next
 * interval. The API only ever reads clan_activity, never RuneProfile.
 */

import { createClanActivityTable, createClanAppConfigTable } from '../db/init.js';
import {
  IRON_FORGED_CLAN_NAME,
  collectClanActivities,
  enrichActivity,
  runeProfileFromEnv,
} from './runeprofile/index.js';

export const INTERVAL_MS = 15 * 60_000;
const RETENTION_MS = 30 * 86_400_000;
const STATE_KEY = 'activity_snapshot.attempted_at';

/**
 * @param {object} env
 * @param {number} [now] - Epoch ms; a parameter so tests control the clock.
 * @returns {Promise<{ skipped: true } | { error: string } | { stored: number }>}
 */
export async function runActivitySnapshotCron(env, now = Date.now()) {
  const db = env.EVENT_TRACK_DB;
  if (!db) return { skipped: true };
  await createClanAppConfigTable(db);
  await createClanActivityTable(db);

  const state = await db
    .prepare('SELECT value FROM clan_app_config WHERE key = ?')
    .bind(STATE_KEY)
    .first();
  const last = Number(state?.value);
  if (Number.isFinite(last) && now - last < INTERVAL_MS) return { skipped: true };
  await db
    .prepare('INSERT OR REPLACE INTO clan_app_config (key, value) VALUES (?, ?)')
    .bind(STATE_KEY, String(now))
    .run();

  let feed;
  try {
    // One page of 50: collectClanActivities would otherwise page up to 4 requests.
    feed = await collectClanActivities(
      runeProfileFromEnv(env, { maxRetries: 0 }),
      IRON_FORGED_CLAN_NAME,
      {
        limit: 50,
        maxPages: 1,
      },
    );
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }

  const storedAt = new Date(now).toISOString();
  const upsert = db.prepare(
    `INSERT INTO clan_activity (id, type, rsn, occurred_at, payload_json, stored_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json`,
  );
  const writes = [];
  for (const raw of feed.activities) {
    const a = enrichActivity(raw);
    if (!a.account?.username || !a.type || a.createdAtMs == null) continue;
    writes.push(
      upsert.bind(
        a.id,
        a.type,
        a.account.username,
        new Date(a.createdAtMs).toISOString(),
        JSON.stringify(a.data ?? {}),
        storedAt,
      ),
    );
  }
  if (writes.length) await db.batch(writes);
  await db
    .prepare('DELETE FROM clan_activity WHERE occurred_at < ?')
    .bind(new Date(now - RETENTION_MS).toISOString())
    .run();
  return { stored: writes.length };
}
