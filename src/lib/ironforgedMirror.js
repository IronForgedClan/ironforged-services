/**
 * Iron Forged API → D1 mirror.
 *
 * Cron-driven, rate-limit aware. Target: full roster score/breakdown refresh ~hourly.
 * Join key for our clan data: discord_id. Score path uses IF nickname as RSN.
 */

import { pruneDepartedSignups } from './seasonalSignups.js';
import { ironforgedGet, normalizeRsnKey, resolveIronforgedConfig } from './ironforgedApi.js';
import { applyIronforgedMembershipSync } from './ironforgedMembershipSync.js';

/** Per-minute request budgets (under the IF 30/route/min cap). */
const BUDGET = {
  // Roster is ~500; need ≥5 pages of 100 to finish in one pass before membership apply.
  members: 8,
  scores: 20,
  breakdowns: 20,
  ingots: 10,
};

/** How often to re-pull the full members list. */
const MEMBERS_REFRESH_MS = 30 * 60 * 1000;

/** Soft target: re-sync a member score/breakdown within this window. */
export const IRONFORGED_FRESHNESS_MS = 60 * 60 * 1000;

let mirrorRunning = false;

/**
 * Ensure mirror tables exist on EVENT_TRACK_DB.
 * @param {D1Database} db
 */
export async function ensureIronforgedMirrorTables(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ironforged_members (
        id TEXT PRIMARY KEY,
        discord_id TEXT,
        nickname TEXT NOT NULL,
        rsn_key TEXT NOT NULL,
        role TEXT,
        rank TEXT,
        joined_date TEXT,
        is_booster INTEGER NOT NULL DEFAULT 0,
        is_prospect INTEGER NOT NULL DEFAULT 0,
        is_blacklisted INTEGER NOT NULL DEFAULT 0,
        is_banned INTEGER NOT NULL DEFAULT 0,
        synced_at TEXT NOT NULL,
        raw_json TEXT
      )`,
    )
    .run();
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_ironforged_members_discord ON ironforged_members(discord_id)`,
    )
    .run();
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_ironforged_members_rsn ON ironforged_members(rsn_key)`)
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ironforged_scores (
        rsn_key TEXT PRIMARY KEY,
        player_name TEXT NOT NULL,
        discord_id TEXT,
        member_id TEXT,
        total_points INTEGER,
        rank TEXT,
        synced_at TEXT NOT NULL,
        raw_json TEXT
      )`,
    )
    .run();
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_ironforged_scores_discord ON ironforged_scores(discord_id)`,
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ironforged_score_breakdowns (
        rsn_key TEXT PRIMARY KEY,
        player_name TEXT NOT NULL,
        discord_id TEXT,
        member_id TEXT,
        total_points INTEGER,
        rank TEXT,
        breakdown_json TEXT NOT NULL,
        synced_at TEXT NOT NULL
      )`,
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ironforged_ingots (
        member_id TEXT PRIMARY KEY,
        discord_id TEXT,
        nickname TEXT,
        ingots INTEGER NOT NULL DEFAULT 0,
        synced_at TEXT NOT NULL,
        raw_json TEXT
      )`,
    )
    .run();
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_ironforged_ingots_discord ON ironforged_ingots(discord_id)`,
    )
    .run();

  await db
    .prepare(
      'CREATE TABLE IF NOT EXISTS ironforged_sync_attempts (kind TEXT NOT NULL, member_id TEXT NOT NULL, attempted_at TEXT NOT NULL, PRIMARY KEY (kind, member_id))',
    )
    .run();
  // Members staff asked to refresh first (seasonal sign-ups "Update"); cleared once their ingots sync.
  await db
    .prepare(
      'CREATE TABLE IF NOT EXISTS ironforged_ingot_priority (member_id TEXT PRIMARY KEY, requested_at TEXT NOT NULL)',
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ironforged_sync_state (
        job TEXT PRIMARY KEY,
        cursor TEXT,
        last_run_at TEXT,
        last_ok_at TEXT,
        last_error TEXT,
        last_request_id TEXT,
        stats_json TEXT
      )`,
    )
    .run();
}

async function getSyncState(db, job) {
  return (
    (await db.prepare('SELECT * FROM ironforged_sync_state WHERE job = ?').bind(job).first()) || {
      job,
      cursor: null,
      last_run_at: null,
      last_ok_at: null,
      last_error: null,
      last_request_id: null,
      stats_json: null,
    }
  );
}

async function putSyncState(db, job, patch) {
  const prev = await getSyncState(db, job);
  const next = { ...prev, ...patch, job };
  await db
    .prepare(
      `INSERT INTO ironforged_sync_state (job, cursor, last_run_at, last_ok_at, last_error, last_request_id, stats_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(job) DO UPDATE SET
         cursor = excluded.cursor,
         last_run_at = excluded.last_run_at,
         last_ok_at = excluded.last_ok_at,
         last_error = excluded.last_error,
         last_request_id = excluded.last_request_id,
         stats_json = excluded.stats_json`,
    )
    .bind(
      job,
      next.cursor ?? null,
      next.last_run_at ?? null,
      next.last_ok_at ?? null,
      next.last_error ?? null,
      next.last_request_id ?? null,
      next.stats_json ?? null,
    )
    .run();
}

/**
 * Upsert one IF member API row into the D1 mirror.
 *
 * @param {D1Database} db
 * @param {object} m - IF member payload
 * @param {string} [nowIso]
 */
export async function upsertIronforgedMemberRow(db, m, nowIso = new Date().toISOString()) {
  const id = String(m?.id || '').trim();
  const nickname = String(m?.nickname || '').trim();
  if (!id || !nickname) return false;
  const discordId = m.discord_id != null ? String(m.discord_id) : null;
  const rsnKey = normalizeRsnKey(nickname);
  await db
    .prepare(
      `INSERT INTO ironforged_members (
        id, discord_id, nickname, rsn_key, role, rank, joined_date,
        is_booster, is_prospect, is_blacklisted, is_banned, synced_at, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        discord_id = excluded.discord_id,
        nickname = excluded.nickname,
        rsn_key = excluded.rsn_key,
        role = excluded.role,
        rank = excluded.rank,
        joined_date = excluded.joined_date,
        is_booster = excluded.is_booster,
        is_prospect = excluded.is_prospect,
        is_blacklisted = excluded.is_blacklisted,
        is_banned = excluded.is_banned,
        synced_at = excluded.synced_at,
        raw_json = excluded.raw_json`,
    )
    .bind(
      id,
      discordId,
      nickname,
      rsnKey,
      m.role != null ? String(m.role) : null,
      m.rank != null ? String(m.rank) : null,
      m.joined_date != null ? String(m.joined_date) : null,
      m.is_booster ? 1 : 0,
      m.is_prospect ? 1 : 0,
      m.is_blacklisted ? 1 : 0,
      m.is_banned ? 1 : 0,
      nowIso,
      JSON.stringify(m),
    )
    .run();
  return true;
}

/**
 * Sync paginated members list into D1.
 * @param {Record<string, any>} env
 * @param {D1Database} db
 * @param {{ force?: boolean }} [opts]
 */
async function syncMembers(env, db, opts = {}) {
  const state = await getSyncState(db, 'members');
  const lastOk = state.last_ok_at ? Date.parse(state.last_ok_at) : 0;
  if (!opts.force && lastOk && Date.now() - lastOk < MEMBERS_REFRESH_MS) {
    return { skipped: true, reason: 'fresh', complete: true };
  }

  let offset = 0;
  let used = 0;
  let upserted = 0;
  let complete = false;
  const nowIso = new Date().toISOString();
  const seenIds = new Set();

  while (used < BUDGET.members) {
    used += 1;
    const res = await ironforgedGet(env, `/members?limit=100&offset=${offset}&filter=active`);
    if (!res.ok) {
      await putSyncState(db, 'members', {
        last_run_at: nowIso,
        last_error: res.errorMessage,
        last_request_id: res.requestId,
        stats_json: JSON.stringify({ upserted, offset, used, error: res.errorCode }),
      });
      return {
        ok: false,
        complete: false,
        rateLimited: res.status === 429,
        error: res.errorMessage,
      };
    }

    const members = Array.isArray(res.data?.members) ? res.data.members : [];
    const total = Number(res.data?.total) || 0;

    for (const m of members) {
      const id = String(m.id || '').trim();
      if (!id) continue;
      seenIds.add(id);
      if (await upsertIronforgedMemberRow(db, m, nowIso)) upserted += 1;
    }

    offset += members.length;
    if (!members.length || offset >= total) {
      complete = true;
      break;
    }
  }

  let pruned = 0;
  if (complete && seenIds.size > 0) {
    const { results: existing } = await db.prepare('SELECT id FROM ironforged_members').all();
    for (const row of existing || []) {
      const id = String(row.id);
      if (seenIds.has(id)) continue;
      await db.prepare('DELETE FROM ironforged_members WHERE id = ?').bind(id).run();
      pruned += 1;
    }
  }

  await putSyncState(db, 'members', {
    cursor: String(offset),
    last_run_at: nowIso,
    // Only mark fresh when the full roster page walk finished — otherwise membership
    // deactivate-missing would drop people still pending on later pages.
    last_ok_at: complete ? nowIso : state.last_ok_at || null,
    last_error: complete ? null : 'incomplete_page_walk',
    last_request_id: null,
    stats_json: JSON.stringify({ upserted, offset, used, complete, pruned }),
  });
  return { ok: true, upserted, used, complete, pruned };
}

/** Members tried within the freshness window are not picked again, even if the call failed. */
const attemptCutoff = () => new Date(Date.now() - IRONFORGED_FRESHNESS_MS).toISOString();

/**
 * Stamp a member before calling IF, so a failure (or a reply whose player_name keys elsewhere)
 * waits for the next window instead of holding the head of the queue every minute.
 * @param {D1Database} db
 * @param {'scores'|'breakdowns'|'ingots'} kind
 * @param {string} memberId
 */
async function markAttempt(db, kind, memberId) {
  await db
    .prepare(
      'INSERT INTO ironforged_sync_attempts (kind, member_id, attempted_at) VALUES (?, ?, ?) ON CONFLICT(kind, member_id) DO UPDATE SET attempted_at = excluded.attempted_at',
    )
    .bind(kind, String(memberId), new Date().toISOString())
    .run();
}

/**
 * Pick members needing a stale refresh for a given mirror table.
 * @param {D1Database} db
 * @param {'scores'|'breakdowns'|'ingots'} kind
 * @param {number} limit
 */
async function pickStaleMembers(db, kind, limit) {
  if (kind === 'ingots') {
    const { results } = await db
      .prepare(
        `SELECT m.id AS member_id, m.discord_id, m.nickname, m.rsn_key,
                i.synced_at AS mirrored_at, p.member_id IS NOT NULL AS prioritized
         FROM ironforged_members m
         LEFT JOIN ironforged_ingots i ON i.member_id = m.id
         LEFT JOIN ironforged_sync_attempts a ON a.kind = ? AND a.member_id = m.id
         LEFT JOIN ironforged_ingot_priority p ON p.member_id = m.id
         WHERE m.is_banned = 0 AND m.is_blacklisted = 0
           AND (a.attempted_at IS NULL OR a.attempted_at < ? OR (p.member_id IS NOT NULL AND a.attempted_at < p.requested_at))
         ORDER BY CASE WHEN p.member_id IS NOT NULL THEN 0 WHEN i.synced_at IS NULL THEN 1 ELSE 2 END,
                  i.synced_at ASC
         LIMIT ?`,
      )
      .bind(kind, attemptCutoff(), limit)
      .all();
    return results || [];
  }

  const joinTable = kind === 'scores' ? 'ironforged_scores' : 'ironforged_score_breakdowns';
  const { results } = await db
    .prepare(
      `SELECT m.id AS member_id, m.discord_id, m.nickname, m.rsn_key,
              t.synced_at AS mirrored_at
       FROM ironforged_members m
       LEFT JOIN ${joinTable} t ON t.rsn_key = m.rsn_key
       LEFT JOIN ironforged_sync_attempts a ON a.kind = ? AND a.member_id = m.id
       WHERE m.is_banned = 0 AND m.is_blacklisted = 0
         AND (a.attempted_at IS NULL OR a.attempted_at < ?)
       ORDER BY CASE WHEN t.synced_at IS NULL THEN 0 ELSE 1 END,
                t.synced_at ASC
       LIMIT ?`,
    )
    .bind(kind, attemptCutoff(), limit)
    .all();
  return results || [];
}

function isFresh(syncedAt) {
  if (!syncedAt) return false;
  const t = Date.parse(syncedAt);
  return Number.isFinite(t) && Date.now() - t < IRONFORGED_FRESHNESS_MS;
}

async function syncScores(env, db) {
  const candidates = await pickStaleMembers(db, 'scores', BUDGET.scores);
  const nowIso = new Date().toISOString();
  let synced = 0;
  let failed = 0;
  let rateLimited = false;

  for (const row of candidates) {
    if (isFresh(row.mirrored_at)) continue;
    await markAttempt(db, 'scores', row.member_id);
    const rsn = encodeURIComponent(row.nickname);
    const res = await ironforgedGet(env, `/score/${rsn}`);
    if (res.status === 429) {
      rateLimited = true;
      await putSyncState(db, 'scores', {
        last_run_at: nowIso,
        last_error: res.errorMessage,
        last_request_id: res.requestId,
        stats_json: JSON.stringify({ synced, failed, rateLimited: true }),
      });
      break;
    }
    if (!res.ok) {
      failed += 1;
      continue;
    }
    const playerName = String(res.data?.player_name || row.nickname);
    const rsnKey = normalizeRsnKey(playerName);
    await db
      .prepare(
        `INSERT INTO ironforged_scores (
          rsn_key, player_name, discord_id, member_id, total_points, rank, synced_at, raw_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(rsn_key) DO UPDATE SET
          player_name = excluded.player_name,
          discord_id = excluded.discord_id,
          member_id = excluded.member_id,
          total_points = excluded.total_points,
          rank = excluded.rank,
          synced_at = excluded.synced_at,
          raw_json = excluded.raw_json`,
      )
      .bind(
        rsnKey,
        playerName,
        row.discord_id != null ? String(row.discord_id) : null,
        row.member_id != null ? String(row.member_id) : null,
        Number(res.data?.total_points) || 0,
        res.data?.rank != null ? String(res.data.rank) : null,
        nowIso,
        JSON.stringify(res.data),
      )
      .run();
    synced += 1;
  }

  const scorePatch = {
    last_run_at: nowIso,
    last_error: rateLimited ? 'rate_limited' : failed && !synced ? 'all_failed' : null,
    stats_json: JSON.stringify({ synced, failed, rateLimited, candidates: candidates.length }),
  };
  if (synced > 0) scorePatch.last_ok_at = nowIso;
  await putSyncState(db, 'scores', scorePatch);
  return { synced, failed, rateLimited };
}

async function syncBreakdowns(env, db) {
  const candidates = await pickStaleMembers(db, 'breakdowns', BUDGET.breakdowns);
  const nowIso = new Date().toISOString();
  let synced = 0;
  let failed = 0;
  let rateLimited = false;

  for (const row of candidates) {
    if (isFresh(row.mirrored_at)) continue;
    await markAttempt(db, 'breakdowns', row.member_id);
    const rsn = encodeURIComponent(row.nickname);
    const res = await ironforgedGet(env, `/score/${rsn}/breakdown`);
    if (res.status === 429) {
      rateLimited = true;
      await putSyncState(db, 'breakdowns', {
        last_run_at: nowIso,
        last_error: res.errorMessage,
        last_request_id: res.requestId,
        stats_json: JSON.stringify({ synced, failed, rateLimited: true }),
      });
      break;
    }
    if (!res.ok) {
      failed += 1;
      continue;
    }
    const playerName = String(res.data?.player_name || row.nickname);
    const rsnKey = normalizeRsnKey(playerName);
    await db
      .prepare(
        `INSERT INTO ironforged_score_breakdowns (
          rsn_key, player_name, discord_id, member_id, total_points, rank, breakdown_json, synced_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(rsn_key) DO UPDATE SET
          player_name = excluded.player_name,
          discord_id = excluded.discord_id,
          member_id = excluded.member_id,
          total_points = excluded.total_points,
          rank = excluded.rank,
          breakdown_json = excluded.breakdown_json,
          synced_at = excluded.synced_at`,
      )
      .bind(
        rsnKey,
        playerName,
        row.discord_id != null ? String(row.discord_id) : null,
        row.member_id != null ? String(row.member_id) : null,
        Number(res.data?.total_points) || 0,
        res.data?.rank != null ? String(res.data.rank) : null,
        JSON.stringify(res.data),
        nowIso,
      )
      .run();
    synced += 1;
  }

  const breakdownPatch = {
    last_run_at: nowIso,
    last_error: rateLimited ? 'rate_limited' : failed && !synced ? 'all_failed' : null,
    stats_json: JSON.stringify({ synced, failed, rateLimited, candidates: candidates.length }),
  };
  if (synced > 0) breakdownPatch.last_ok_at = nowIso;
  await putSyncState(db, 'breakdowns', breakdownPatch);
  return { synced, failed, rateLimited };
}

/**
 * Moves members to the front of the ingot refresh (even if synced within the hour). Adds no IF calls:
 * the cron still spends its normal per-minute budget, it just takes these first.
 * @param {D1Database} db
 * @param {string[]} memberIds
 * @returns {Promise<number>} how many were queued
 */
export async function prioritizeIngotSync(db, memberIds) {
  const ids = [...new Set(memberIds.filter(Boolean).map(String))];
  if (!ids.length) return 0;
  const now = new Date().toISOString();
  await db.batch(
    ids.map((id) =>
      db
        .prepare(
          'INSERT INTO ironforged_ingot_priority (member_id, requested_at) VALUES (?, ?) ON CONFLICT(member_id) DO UPDATE SET requested_at = excluded.requested_at',
        )
        .bind(id, now),
    ),
  );
  return ids.length;
}

async function syncIngots(env, db) {
  const candidates = await pickStaleMembers(db, 'ingots', BUDGET.ingots);
  const nowIso = new Date().toISOString();
  let synced = 0;
  let failed = 0;
  let rateLimited = false;

  for (const row of candidates) {
    if (isFresh(row.mirrored_at) && !row.prioritized) continue;
    const memberKey = row.discord_id || row.member_id;
    if (!memberKey) {
      failed += 1;
      continue;
    }
    await markAttempt(db, 'ingots', row.member_id);
    const res = await ironforgedGet(env, `/members/${encodeURIComponent(memberKey)}/ingots`);
    if (res.status === 429) {
      rateLimited = true;
      await putSyncState(db, 'ingots', {
        last_run_at: nowIso,
        last_error: res.errorMessage,
        last_request_id: res.requestId,
        stats_json: JSON.stringify({ synced, failed, rateLimited: true }),
      });
      break;
    }
    if (!res.ok) {
      failed += 1;
      continue;
    }
    await db
      .prepare(
        `INSERT INTO ironforged_ingots (member_id, discord_id, nickname, ingots, synced_at, raw_json)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(member_id) DO UPDATE SET
           discord_id = excluded.discord_id,
           nickname = excluded.nickname,
           ingots = excluded.ingots,
           synced_at = excluded.synced_at,
           raw_json = excluded.raw_json`,
      )
      .bind(
        String(row.member_id),
        row.discord_id != null ? String(row.discord_id) : null,
        res.data?.nickname != null ? String(res.data.nickname) : row.nickname,
        Number(res.data?.ingots) || 0,
        nowIso,
        JSON.stringify(res.data),
      )
      .run();
    if (row.prioritized)
      await db
        .prepare('DELETE FROM ironforged_ingot_priority WHERE member_id = ?')
        .bind(String(row.member_id))
        .run();
    synced += 1;
  }

  const ingotPatch = {
    last_run_at: nowIso,
    last_error: rateLimited ? 'rate_limited' : failed && !synced ? 'all_failed' : null,
    stats_json: JSON.stringify({ synced, failed, rateLimited, candidates: candidates.length }),
  };
  if (synced > 0) ingotPatch.last_ok_at = nowIso;
  await putSyncState(db, 'ingots', ingotPatch);
  return { synced, failed, rateLimited };
}

/**
 * Scheduled Iron Forged mirror pass.
 * @param {Record<string, any>} env
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<object>}
 */
export async function runIronforgedMirrorCron(env, opts = {}) {
  if (mirrorRunning) {
    return { skipped: true, reason: 'overlap' };
  }
  mirrorRunning = true;
  const started = Date.now();
  try {
    const db = env.EVENT_TRACK_DB;
    if (!db) return { skipped: true, reason: 'no_db' };

    const cfg = resolveIronforgedConfig(env);
    if (!cfg.apiKey) {
      console.warn('[ironforged-mirror] missing API key for', cfg.label);
      return { skipped: true, reason: 'no_api_key', label: cfg.label };
    }

    await ensureIronforgedMirrorTables(db);

    const members = await syncMembers(env, db, { force: opts.force === true });
    const scores = await syncScores(env, db);
    const breakdowns = await syncBreakdowns(env, db);
    const ingots = await syncIngots(env, db);

    // Membership/RBAC apply only when the active roster mirror is complete (fresh skip
    // counts as complete). Incomplete page walks skip deactivate-missing.
    let membership = { skipped: true, reason: 'members_incomplete' };
    if (members?.complete || members?.skipped) {
      membership = await applyIronforgedMembershipSync(env, {
        deactivateMissing: true,
      });
    }

    // A complete walk just pruned departed members, so sign-ups can follow it (no third-party calls).
    let signups = { skipped: true };
    if (members?.ok && members.complete) {
      try {
        const { getActiveSeasonalEvent } = await import('../routes/clan.js');
        const event = await getActiveSeasonalEvent(db);
        signups = { removed: event ? await pruneDepartedSignups(db, event) : [] };
      } catch (err) {
        signups = { error: String(err?.message || err) };
      }
    }

    const summary = {
      label: cfg.label,
      baseUrl: cfg.baseUrl,
      force: opts.force === true,
      ms: Date.now() - started,
      members,
      scores,
      breakdowns,
      ingots,
      membership,
      signups,
    };
    console.log('[ironforged-mirror]', JSON.stringify(summary));
    return summary;
  } finally {
    mirrorRunning = false;
  }
}

/** Minimum gap between manual per-member ingot pulls (IF route rate limit is 30/min). */
export const MANUAL_INGOTS_COOLDOWN_MS = 60 * 1000;

/** Minimum gap between manual per-member score/breakdown pulls (two IF routes per sync). */
export const MANUAL_POINTS_COOLDOWN_MS = 60 * 1000;

/**
 * Resolve an IF roster row for a profile identity (discord id preferred, then rsn_key).
 *
 * @param {D1Database} db
 * @param {{ discordId?: string|null, rsn?: string|null }} identity
 * @returns {Promise<object|null>}
 */
async function findIronforgedMemberRow(db, identity) {
  const discordId = identity.discordId ? String(identity.discordId) : null;
  const rsnKey = normalizeRsnKey(identity.rsn || '');
  if (discordId) {
    const byDiscord = await db
      .prepare(
        `SELECT id, discord_id, nickname, rsn_key FROM ironforged_members
         WHERE discord_id = ? AND is_banned = 0 AND is_blacklisted = 0
         LIMIT 1`,
      )
      .bind(discordId)
      .first();
    if (byDiscord) return byDiscord;
  }
  if (rsnKey) {
    return (
      (await db
        .prepare(
          `SELECT id, discord_id, nickname, rsn_key FROM ironforged_members
           WHERE rsn_key = ? AND is_banned = 0 AND is_blacklisted = 0
           LIMIT 1`,
        )
        .bind(rsnKey)
        .first()) || null
    );
  }
  return null;
}

/**
 * Pull one member's clan ingots from the Iron Forged API into D1 (manual profile sync).
 * Honors a short cooldown so repeated clicks do not burn the IF route budget.
 *
 * @param {Record<string, any>} env
 * @param {D1Database} db
 * @param {{ discordId?: string|null, rsn?: string|null, force?: boolean }} identity
 * @returns {Promise<{
 *   ok: boolean,
 *   status: number,
 *   skipped?: boolean,
 *   reason?: string|null,
 *   error?: string|null,
 *   ingots: { ingots: number, nickname: string|null, synced_at: string }|null
 * }>}
 */
export async function syncIronforgedIngotsForMember(env, db, identity) {
  await ensureIronforgedMirrorTables(db);

  const cfg = resolveIronforgedConfig(env);
  if (!cfg.apiKey) {
    return { ok: false, status: 503, error: 'Iron Forged API is not configured', ingots: null };
  }

  const member = await findIronforgedMemberRow(db, identity);
  if (!member?.id) {
    return {
      ok: false,
      status: 404,
      error: 'Member not found in the Iron Forged roster mirror yet',
      ingots: null,
    };
  }

  const existing = await db
    .prepare('SELECT * FROM ironforged_ingots WHERE member_id = ? LIMIT 1')
    .bind(String(member.id))
    .first();

  const force = identity.force === true;
  if (!force && existing?.synced_at) {
    const ageMs = Date.now() - Date.parse(existing.synced_at);
    if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < MANUAL_INGOTS_COOLDOWN_MS) {
      return {
        ok: true,
        status: 200,
        skipped: true,
        reason: 'cooldown',
        error: null,
        ingots: {
          ingots: Number(existing.ingots) || 0,
          nickname: existing.nickname != null ? String(existing.nickname) : null,
          synced_at: String(existing.synced_at),
        },
      };
    }
  }

  const memberKey = member.discord_id || member.id;
  const res = await ironforgedGet(env, `/members/${encodeURIComponent(memberKey)}/ingots`);
  if (res.status === 429) {
    return {
      ok: false,
      status: 429,
      error: res.errorMessage || 'Iron Forged API rate limited — try again shortly',
      ingots: existing
        ? {
            ingots: Number(existing.ingots) || 0,
            nickname: existing.nickname != null ? String(existing.nickname) : null,
            synced_at: String(existing.synced_at),
          }
        : null,
    };
  }
  if (!res.ok) {
    return {
      ok: false,
      status: res.status >= 400 && res.status < 600 ? res.status : 502,
      error: res.errorMessage || 'Failed to fetch clan ingots from Iron Forged',
      ingots: existing
        ? {
            ingots: Number(existing.ingots) || 0,
            nickname: existing.nickname != null ? String(existing.nickname) : null,
            synced_at: String(existing.synced_at),
          }
        : null,
    };
  }

  const nowIso = new Date().toISOString();
  const ingotCount = Number(res.data?.ingots) || 0;
  const nickname = res.data?.nickname != null ? String(res.data.nickname) : member.nickname || null;

  await db
    .prepare(
      `INSERT INTO ironforged_ingots (member_id, discord_id, nickname, ingots, synced_at, raw_json)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(member_id) DO UPDATE SET
         discord_id = excluded.discord_id,
         nickname = excluded.nickname,
         ingots = excluded.ingots,
         synced_at = excluded.synced_at,
         raw_json = excluded.raw_json`,
    )
    .bind(
      String(member.id),
      member.discord_id != null ? String(member.discord_id) : null,
      nickname,
      ingotCount,
      nowIso,
      JSON.stringify(res.data),
    )
    .run();

  return {
    ok: true,
    status: 200,
    skipped: false,
    reason: null,
    error: null,
    ingots: {
      ingots: ingotCount,
      nickname,
      synced_at: nowIso,
    },
  };
}

/**
 * Pull one member's clan score + breakdown from the Iron Forged API into D1.
 * Honors a short cooldown so repeated clicks do not burn the IF route budget.
 *
 * @param {Record<string, any>} env
 * @param {D1Database} db
 * @param {{ discordId?: string|null, rsn?: string|null, force?: boolean }} identity
 * @returns {Promise<{
 *   ok: boolean,
 *   status: number,
 *   skipped?: boolean,
 *   reason?: string|null,
 *   error?: string|null,
 *   score: object|null,
 *   breakdown: object|null
 * }>}
 */
export async function syncIronforgedPointsForMember(env, db, identity) {
  await ensureIronforgedMirrorTables(db);

  const cfg = resolveIronforgedConfig(env);
  if (!cfg.apiKey) {
    return {
      ok: false,
      status: 503,
      error: 'Iron Forged API is not configured',
      score: null,
      breakdown: null,
    };
  }

  const member = await findIronforgedMemberRow(db, identity);
  if (!member?.nickname && !identity.rsn) {
    return {
      ok: false,
      status: 404,
      error: 'Member not found in the Iron Forged roster mirror yet',
      score: null,
      breakdown: null,
    };
  }

  const nickname = String(member?.nickname || identity.rsn || '').trim();
  const rsnKey = normalizeRsnKey(nickname);
  if (!rsnKey) {
    return {
      ok: false,
      status: 400,
      error: 'RSN is required',
      score: null,
      breakdown: null,
    };
  }

  const existingScore = await db
    .prepare('SELECT * FROM ironforged_scores WHERE rsn_key = ? LIMIT 1')
    .bind(rsnKey)
    .first();
  const existingBreakdown = await db
    .prepare('SELECT * FROM ironforged_score_breakdowns WHERE rsn_key = ? LIMIT 1')
    .bind(rsnKey)
    .first();

  const force = identity.force === true;
  const newestSynced = [existingScore?.synced_at, existingBreakdown?.synced_at]
    .filter(Boolean)
    .map((value) => Date.parse(String(value)))
    .filter((ms) => Number.isFinite(ms))
    .sort((a, b) => b - a)[0];

  if (!force && newestSynced != null) {
    const ageMs = Date.now() - newestSynced;
    if (ageMs >= 0 && ageMs < MANUAL_POINTS_COOLDOWN_MS) {
      let breakdownPayload = null;
      if (existingBreakdown?.breakdown_json) {
        try {
          breakdownPayload = JSON.parse(existingBreakdown.breakdown_json);
        } catch {
          breakdownPayload = null;
        }
      }
      return {
        ok: true,
        status: 200,
        skipped: true,
        reason: 'cooldown',
        error: null,
        score: existingScore
          ? {
              total_points: existingScore.total_points,
              rank: existingScore.rank,
              player_name: existingScore.player_name,
              synced_at: existingScore.synced_at,
            }
          : null,
        breakdown: existingBreakdown
          ? {
              total_points: existingBreakdown.total_points,
              rank: existingBreakdown.rank,
              player_name: existingBreakdown.player_name,
              synced_at: existingBreakdown.synced_at,
              data: breakdownPayload,
            }
          : null,
      };
    }
  }

  const encodedRsn = encodeURIComponent(nickname);
  const bypass = force ? '?bypass_cache=true' : '';
  const scoreRes = await ironforgedGet(env, `/score/${encodedRsn}${bypass}`);
  if (scoreRes.status === 429) {
    return {
      ok: false,
      status: 429,
      error: scoreRes.errorMessage || 'Iron Forged API rate limited — try again shortly',
      score: null,
      breakdown: null,
    };
  }
  if (!scoreRes.ok) {
    return {
      ok: false,
      status: scoreRes.status >= 400 && scoreRes.status < 600 ? scoreRes.status : 502,
      error: scoreRes.errorMessage || 'Failed to fetch clan score from Iron Forged',
      score: null,
      breakdown: null,
    };
  }

  const breakdownRes = await ironforgedGet(env, `/score/${encodedRsn}/breakdown${bypass}`);
  if (breakdownRes.status === 429) {
    return {
      ok: false,
      status: 429,
      error: breakdownRes.errorMessage || 'Iron Forged API rate limited — try again shortly',
      score: null,
      breakdown: null,
    };
  }
  if (!breakdownRes.ok) {
    return {
      ok: false,
      status: breakdownRes.status >= 400 && breakdownRes.status < 600 ? breakdownRes.status : 502,
      error: breakdownRes.errorMessage || 'Failed to fetch clan score breakdown from Iron Forged',
      score: null,
      breakdown: null,
    };
  }

  const nowIso = new Date().toISOString();
  const playerName = String(scoreRes.data?.player_name || nickname);
  const writeKey = normalizeRsnKey(playerName) || rsnKey;
  const discordId = member?.discord_id != null ? String(member.discord_id) : null;
  const memberId = member?.id != null ? String(member.id) : null;
  const scoreTotal = Number(scoreRes.data?.total_points) || 0;
  const scoreRank = scoreRes.data?.rank != null ? String(scoreRes.data.rank) : null;
  const breakdownTotal = Number(breakdownRes.data?.total_points) || scoreTotal;
  const breakdownRank =
    breakdownRes.data?.rank != null ? String(breakdownRes.data.rank) : scoreRank;

  await db
    .prepare(
      `INSERT INTO ironforged_scores (
        rsn_key, player_name, discord_id, member_id, total_points, rank, synced_at, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(rsn_key) DO UPDATE SET
        player_name = excluded.player_name,
        discord_id = excluded.discord_id,
        member_id = excluded.member_id,
        total_points = excluded.total_points,
        rank = excluded.rank,
        synced_at = excluded.synced_at,
        raw_json = excluded.raw_json`,
    )
    .bind(
      writeKey,
      playerName,
      discordId,
      memberId,
      scoreTotal,
      scoreRank,
      nowIso,
      JSON.stringify(scoreRes.data),
    )
    .run();

  await db
    .prepare(
      `INSERT INTO ironforged_score_breakdowns (
        rsn_key, player_name, discord_id, member_id, total_points, rank, breakdown_json, synced_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(rsn_key) DO UPDATE SET
        player_name = excluded.player_name,
        discord_id = excluded.discord_id,
        member_id = excluded.member_id,
        total_points = excluded.total_points,
        rank = excluded.rank,
        breakdown_json = excluded.breakdown_json,
        synced_at = excluded.synced_at`,
    )
    .bind(
      writeKey,
      playerName,
      discordId,
      memberId,
      breakdownTotal,
      breakdownRank,
      JSON.stringify(breakdownRes.data),
      nowIso,
    )
    .run();

  return {
    ok: true,
    status: 200,
    skipped: false,
    reason: null,
    error: null,
    score: {
      total_points: scoreTotal,
      rank: scoreRank,
      player_name: playerName,
      synced_at: nowIso,
    },
    breakdown: {
      total_points: breakdownTotal,
      rank: breakdownRank,
      player_name: playerName,
      synced_at: nowIso,
      data: breakdownRes.data,
    },
  };
}

/**
 * Load mirrored IF score/breakdown/ingots for the profile endpoint.
 * Prefer discord_id join; fall back to rsn_key.
 *
 * @param {D1Database} db
 * @param {{ discordId?: string|null, rsn?: string|null }} identity
 */
export async function loadIronforgedMirrorForProfile(db, identity) {
  const discordId = identity.discordId ? String(identity.discordId) : null;
  const rsnKey = normalizeRsnKey(identity.rsn || '');

  let score = null;
  let breakdown = null;
  let ingots = null;

  if (discordId) {
    score = await db
      .prepare('SELECT * FROM ironforged_scores WHERE discord_id = ? LIMIT 1')
      .bind(discordId)
      .first();
    breakdown = await db
      .prepare('SELECT * FROM ironforged_score_breakdowns WHERE discord_id = ? LIMIT 1')
      .bind(discordId)
      .first();
    ingots = await db
      .prepare('SELECT * FROM ironforged_ingots WHERE discord_id = ? LIMIT 1')
      .bind(discordId)
      .first();
  }

  if (!score && rsnKey) {
    score = await db
      .prepare('SELECT * FROM ironforged_scores WHERE rsn_key = ? LIMIT 1')
      .bind(rsnKey)
      .first();
  }
  if (!breakdown && rsnKey) {
    breakdown = await db
      .prepare('SELECT * FROM ironforged_score_breakdowns WHERE rsn_key = ? LIMIT 1')
      .bind(rsnKey)
      .first();
  }

  let breakdownPayload = null;
  if (breakdown?.breakdown_json) {
    try {
      breakdownPayload = JSON.parse(breakdown.breakdown_json);
    } catch {
      breakdownPayload = null;
    }
  }

  return {
    score: score
      ? {
          total_points: score.total_points,
          rank: score.rank,
          player_name: score.player_name,
          synced_at: score.synced_at,
        }
      : null,
    breakdown: breakdown
      ? {
          total_points: breakdown.total_points,
          rank: breakdown.rank,
          player_name: breakdown.player_name,
          synced_at: breakdown.synced_at,
          data: breakdownPayload,
        }
      : null,
    ingots: ingots
      ? {
          ingots: ingots.ingots,
          nickname: ingots.nickname,
          synced_at: ingots.synced_at,
        }
      : null,
  };
}

/**
 * Read sync-state rows for the admin IF sync UI.
 *
 * @param {D1Database} db
 */
export async function getIronforgedSyncStatus(db) {
  await ensureIronforgedMirrorTables(db);
  const jobs = ['members', 'scores', 'breakdowns', 'ingots'];
  const out = {};
  for (const job of jobs) {
    out[job] = await getSyncState(db, job);
  }
  const memberCount = await db.prepare('SELECT COUNT(*) AS c FROM ironforged_members').first();
  return {
    jobs: out,
    memberCount: Number(memberCount?.c) || 0,
    mirrorRunning,
  };
}

/**
 * Pull one member roster row from IF (`GET /members/{id}`) into D1.
 *
 * @param {Record<string, any>} env
 * @param {D1Database} db
 * @param {{ discordId?: string|null, memberId?: string|null, rsn?: string|null }} identity
 */
export async function syncIronforgedMemberRecord(env, db, identity) {
  await ensureIronforgedMirrorTables(db);
  const cfg = resolveIronforgedConfig(env);
  if (!cfg.apiKey) {
    return { ok: false, status: 503, error: 'Iron Forged API is not configured', member: null };
  }

  let key =
    (identity.discordId && String(identity.discordId).trim()) ||
    (identity.memberId && String(identity.memberId).trim()) ||
    '';

  if (!key) {
    const existing = await findIronforgedMemberRow(db, identity);
    key = existing?.discord_id || existing?.id || '';
  }

  if (!key) {
    return {
      ok: false,
      status: 404,
      error: 'Provide a Discord id (or an RSN already present in the IF mirror)',
      member: null,
    };
  }

  const res = await ironforgedGet(env, `/members/${encodeURIComponent(key)}`);
  if (!res.ok) {
    return {
      ok: false,
      status: res.status >= 400 && res.status < 600 ? res.status : 502,
      error: res.errorMessage || 'Failed to fetch member from Iron Forged',
      member: null,
    };
  }

  const payload = res.data && typeof res.data === 'object' ? res.data : null;
  if (!payload) {
    return { ok: false, status: 502, error: 'Empty member payload from Iron Forged', member: null };
  }

  const nowIso = new Date().toISOString();
  await upsertIronforgedMemberRow(db, payload, nowIso);
  return {
    ok: true,
    status: 200,
    member: {
      id: String(payload.id || ''),
      discord_id: payload.discord_id != null ? String(payload.discord_id) : null,
      nickname: payload.nickname != null ? String(payload.nickname) : null,
      role: payload.role != null ? String(payload.role) : null,
      rank: payload.rank != null ? String(payload.rank) : null,
      synced_at: nowIso,
    },
  };
}

/**
 * Full one-user refresh from IF: roster row → points → ingots → AUTH/clan apply.
 *
 * @param {Record<string, any>} env
 * @param {D1Database} db
 * @param {{ discordId?: string|null, rsn?: string|null, force?: boolean }} identity
 */
export async function syncIronforgedUserBundle(env, db, identity) {
  const { applyIronforgedMembershipSyncForUser } = await import('./ironforgedMembershipSync.js');
  const force = identity.force !== false;

  const memberResult = await syncIronforgedMemberRecord(env, db, identity);
  // If member fetch failed but we already have a mirror row, still try points/ingots.
  const points = await syncIronforgedPointsForMember(env, db, { ...identity, force });
  const ingots = await syncIronforgedIngotsForMember(env, db, { ...identity, force });

  let discordId = identity.discordId ? String(identity.discordId) : null;
  if (!discordId && memberResult.member?.discord_id) {
    discordId = memberResult.member.discord_id;
  }
  if (!discordId) {
    const row = await findIronforgedMemberRow(db, identity);
    discordId = row?.discord_id ? String(row.discord_id) : null;
  }

  let membership = { skipped: true, reason: 'no_discord_id' };
  if (discordId) {
    membership = await applyIronforgedMembershipSyncForUser(env, discordId);
  }

  const ok = Boolean(points.ok || ingots.ok || memberResult.ok);
  return {
    ok,
    status: ok ? 200 : memberResult.status || points.status || ingots.status || 502,
    member: memberResult,
    points,
    ingots,
    membership,
  };
}
