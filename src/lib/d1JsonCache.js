/**
 * Small durable JSON cache on EVENT_TRACK_DB.clan_app_config.
 * Survives isolate cold starts; best-effort writes never throw.
 */

/**
 * Ensure the generic config/cache table exists (idempotent).
 *
 * @param {D1Database} db
 */
export async function ensureJsonCacheTable(db) {
  if (!db) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS clan_app_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`,
    )
    .run()
    .catch(() => {});
}

/**
 * Read a cached JSON payload when still within `ttlMs`.
 *
 * @param {D1Database|null|undefined} db
 * @param {string} key
 * @param {number} ttlMs Max age; older rows are treated as a miss (null).
 * @returns {Promise<{ data: any, ageMs: number, fetchedAt: number }|null>}
 */
export async function getCachedJson(db, key, ttlMs) {
  if (!db || !key) return null;
  try {
    await ensureJsonCacheTable(db);
    const row = await db
      .prepare('SELECT value, updated_at FROM clan_app_config WHERE key = ?')
      .bind(key)
      .first();
    if (!row?.value) return null;
    const parsed = JSON.parse(String(row.value));
    const fetchedAt =
      Number(parsed?.__cachedAt) ||
      Date.parse(String(row.updated_at || '')) ||
      0;
    if (!fetchedAt) return null;
    const ageMs = Date.now() - fetchedAt;
    if (ageMs < 0) return null;
    if (Number.isFinite(ttlMs) && ageMs > ttlMs) return null;
    return { data: parsed?.payload ?? parsed, ageMs, fetchedAt };
  } catch {
    return null;
  }
}

/**
 * Write a JSON payload with an embedded fetch timestamp.
 *
 * @param {D1Database|null|undefined} db
 * @param {string} key
 * @param {any} payload
 */
export async function setCachedJson(db, key, payload) {
  if (!db || !key) return;
  try {
    await ensureJsonCacheTable(db);
    const envelope = {
      __cachedAt: Date.now(),
      payload,
    };
    await db
      .prepare(
        'INSERT OR REPLACE INTO clan_app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
      )
      .bind(key, JSON.stringify(envelope))
      .run();
  } catch {
    /* best-effort */
  }
}

/**
 * Serve from isolate Map → D1 → producer. Always write-through on fresh produce.
 * On producer failure, returns last D1 snapshot if `staleOkMs` allows.
 *
 * @param {object} opts
 * @param {Map<string, { at: number, value: any }>} opts.memory
 * @param {number} opts.memoryTtlMs
 * @param {D1Database|null|undefined} opts.db
 * @param {string} opts.key
 * @param {number} opts.d1TtlMs
 * @param {number} [opts.staleOkMs] Max age to serve on upstream failure (default 6h)
 * @param {() => Promise<any>} opts.produce
 */
export async function cachedJsonResponse({
  memory,
  memoryTtlMs,
  db,
  key,
  d1TtlMs,
  staleOkMs = 6 * 60 * 60 * 1000,
  produce,
}) {
  const memHit = memory?.get?.(key);
  if (memHit && Date.now() - memHit.at < memoryTtlMs) {
    return { data: memHit.value, source: 'memory' };
  }

  const d1Hit = await getCachedJson(db, key, d1TtlMs);
  if (d1Hit) {
    memory?.set?.(key, { at: Date.now(), value: d1Hit.data });
    return { data: d1Hit.data, source: 'd1' };
  }

  try {
    const fresh = await produce();
    memory?.set?.(key, { at: Date.now(), value: fresh });
    await setCachedJson(db, key, fresh);
    return { data: fresh, source: 'live' };
  } catch (err) {
    // On upstream failure, serve a longer-lived emergency snapshot when present.
    const emergency = await getCachedJson(db, key, staleOkMs);
    if (emergency) {
      memory?.set?.(key, { at: Date.now(), value: emergency.data });
      return { data: emergency.data, source: 'd1-stale', error: err };
    }
    throw err;
  }
}
