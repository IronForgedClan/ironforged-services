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
 * @returns {Promise<{ skipped: true } | { error: string } | { added: number }>}
 */
export async function runActivitySnapshotCron(env, now = Date.now()) {
  const db = env.EVENT_TRACK_DB;
  if (!db) return { skipped: true };
  // One atomic statement is both the due check and the stamp: it writes only when the stored time
  // is at least INTERVAL_MS old (or absent), so overlapping runs cannot both claim. A skipped tick
  // costs this one statement.
  const claim = () =>
    db
      .prepare(
        `INSERT INTO clan_app_config (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE CAST(clan_app_config.value AS INTEGER) <= ?3`,
      )
      .bind(STATE_KEY, String(now), now - INTERVAL_MS)
      .run();
  let claimed;
  try {
    claimed = await claim();
  } catch {
    // First run on a fresh database: the config table does not exist yet.
    await createClanAppConfigTable(db);
    claimed = await claim();
  }
  if (claimed.meta?.changes !== 1) return { skipped: true };
  await createClanActivityTable(db);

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
     ON CONFLICT(id) DO NOTHING`,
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
  // changes is 0 for a row already stored, so the count (and the audit) reflects new rows only.
  const results = writes.length ? await db.batch(writes) : [];
  const added = results.reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
  await db
    .prepare('DELETE FROM clan_activity WHERE occurred_at < ?')
    .bind(new Date(now - RETENTION_MS).toISOString())
    .run();
  return { added };
}
