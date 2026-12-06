/**
 * Seasonal event analytics (WOM boss/raid KC, drops, EHB per roster member), cached in the isolate
 * and in D1. Used by GET /clan/seasonal-event/analytics in seasonalBoard.js; no routes here.
 */

import { womGet } from '../../lib/wom.js';
import { normalizeRsnKey } from './shared.js';
import { scheduleBackground, parseLooseDateToIso } from './sheets.js';
import {
  readTeamSheetSubmissions,
  fetchSheetScoreboard,
  mergeEventWithSheetRuntime,
  fetchSheetEventConfig,
  fetchSheetDropCatalog,
  fetchSheetManualRoster,
  fetchSheetTabWithFallback,
  buildResourceImageLookup,
} from './seasonalSheet.js';

// ---------------------------------------------------------------------------
// Seasonal analytics ("Seasonal Breakdown" staff tool)
//
// Aggregates the whole event into three views: boss/raid kill counts and EHB
// gained (from WOM, per roster member, over the event window) and drops (from
// the per-team submission sheet tabs). The WOM pass is the expensive part
// (one /gained call per roster member), so the full result is cached per
// isolate for a few minutes and served instantly to subsequent viewers.
// ---------------------------------------------------------------------------

/** WOM boss metrics counted as raids in the seasonal raid breakdown. */
const SEASONAL_RAID_METRICS = new Set([
  'chambers_of_xeric',
  'chambers_of_xeric_challenge_mode',
  'theatre_of_blood',
  'theatre_of_blood_hard_mode',
  'tombs_of_amascut',
  'tombs_of_amascut_expert',
]);

const SEASONAL_SLAYER_METRICS = new Set([
  'abyssal_sire',
  'alchemical_hydra',
  'araxxor',
  'cerberus',
  'grotesque_guardians',
  'kraken',
  'thermonuclear_smoke_devil',
]);

const SEASONAL_WILDERNESS_METRICS = new Set([
  'artio',
  'callisto',
  'calvarion',
  'chaos_elemental',
  'chaos_fanatic',
  'crazy_archaeologist',
  'king_black_dragon',
  'scorpia',
  'spindel',
  'venenatis',
  'vetion',
]);

const SEASONAL_SKILLING_METRICS = new Set(['tempoross', 'wintertodt', 'zalcano']);

/**
 * Classifies a WOM boss metric for Results typing.
 * Quest bosses and minigames are treated as generic `boss`.
 *
 * @param {string} metric
 * @returns {'raid'|'slayer'|'wilderness'|'skilling'|'boss'}
 */
function classifySeasonalBossType(metric) {
  const key = String(metric || '')
    .trim()
    .toLowerCase();
  if (SEASONAL_RAID_METRICS.has(key)) return 'raid';
  if (SEASONAL_SLAYER_METRICS.has(key)) return 'slayer';
  if (SEASONAL_WILDERNESS_METRICS.has(key)) return 'wilderness';
  if (SEASONAL_SKILLING_METRICS.has(key)) return 'skilling';
  return 'boss';
}

/** In-isolate cache TTL for the (expensive) seasonal analytics aggregation. */
export const SEASONAL_ANALYTICS_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
/** A staff "refresh" is ignored until the snapshot is at least this old (one roster fan-out each). */
export const SEASONAL_ANALYTICS_MIN_REFRESH_MS = 30 * 60 * 1000;
/** clan_app_config key prefix under which analytics snapshots are persisted (per window). */
const SEASONAL_ANALYTICS_D1_PREFIX = 'seasonal_analytics::';
/** cacheKey -> { data: object|null, ts: number, inflight: Promise<object>|null } */
export const seasonalAnalyticsCache = new Map();

/**
 * Reads a persisted analytics snapshot from D1 (`clan_app_config`). Snapshots survive isolate churn,
 * so any warm worker (or a fresh one after the cron warms it) can serve instantly. Freshness is
 * derived from the payload's own `meta.generated_at`.
 *
 * @param {object} db D1 database binding (`env.EVENT_TRACK_DB`).
 * @param {string} cacheKey Window-scoped cache key.
 * @returns {Promise<{data: object, ts: number}|null>} Parsed snapshot + generation epoch, or null.
 */
export async function readSeasonalAnalyticsFromD1(db, cacheKey) {
  try {
    const row = await db
      .prepare('SELECT value FROM clan_app_config WHERE key = ?')
      .bind(`${SEASONAL_ANALYTICS_D1_PREFIX}${cacheKey}`)
      .first();
    if (!row?.value) return null;
    const data = JSON.parse(row.value);
    const ts = Date.parse(data?.meta?.generated_at || '') || 0;
    return { data, ts };
  } catch {
    return null;
  }
}

/**
 * Persists an analytics snapshot to D1 so other isolates (and cold starts) can serve it instantly.
 * Best-effort — a write failure is swallowed (the in-isolate cache still holds the result).
 *
 * @param {object} db D1 database binding.
 * @param {string} cacheKey Window-scoped cache key.
 * @param {object} data Computed analytics payload.
 */
async function writeSeasonalAnalyticsToD1(db, cacheKey, data) {
  try {
    await db
      .prepare(
        'INSERT OR REPLACE INTO clan_app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
      )
      .bind(`${SEASONAL_ANALYTICS_D1_PREFIX}${cacheKey}`, JSON.stringify(data))
      .run();
  } catch {
    /* best-effort persistence */
  }
}

/**
 * Ensures a background analytics compute is running for the given window, deduped per isolate via
 * the in-flight promise. On completion the result is stored in both the in-isolate cache and D1.
 * The promise is attached to the current execution context so the runtime keeps the isolate alive;
 * because the client polls every few seconds, each poll re-extends that lifetime.
 *
 * @param {object} db D1 database binding.
 * @param {object} event Active seasonal event row.
 * @param {Record<string, unknown>} env Worker env.
 * @param {string} cacheKey Window-scoped cache key.
 * @param {{startIso: string|null, endIso: string|null}} windowOverride Window overrides.
 * @returns {Promise<object>} The in-flight (or freshly started) compute promise.
 */
export function ensureSeasonalAnalyticsCompute(db, event, env, cacheKey, windowOverride) {
  const existing = seasonalAnalyticsCache.get(cacheKey);
  if (existing?.inflight) {
    scheduleBackground(existing.inflight);
    return existing.inflight;
  }
  const inflight = computeSeasonalAnalytics(event, env, windowOverride)
    .then((data) => {
      seasonalAnalyticsCache.set(cacheKey, { data, ts: Date.now(), inflight: null });
      scheduleBackground(writeSeasonalAnalyticsToD1(db, cacheKey, data));
      return data;
    })
    .catch((e) => {
      const prior = seasonalAnalyticsCache.get(cacheKey);
      seasonalAnalyticsCache.set(cacheKey, {
        data: prior?.data || null,
        ts: prior?.ts || 0,
        inflight: null,
      });
      throw e;
    });
  seasonalAnalyticsCache.set(cacheKey, {
    data: existing?.data || null,
    ts: existing?.ts || 0,
    inflight,
  });
  scheduleBackground(inflight);
  return inflight;
}

/**
 * Formats a WOM metric key into a readable label (e.g. `duke_sucellus` -> `Duke Sucellus`).
 *
 * @param {string} metric WOM metric key.
 * @returns {string} Human-readable name.
 */
function titleizeWomMetric(metric) {
  return String(metric || '')
    .split('_')
    .map((chunk) => (chunk ? chunk.charAt(0).toUpperCase() + chunk.slice(1) : chunk))
    .join(' ')
    .trim();
}

/**
 * Lightweight boss/item join key for matching a submission to the drop-values catalog. Both come
 * from the same sheet, so a case/whitespace-insensitive key (punctuation preserved) matches exactly.
 *
 * @param {unknown} boss Boss key.
 * @param {unknown} item Item name.
 * @returns {string} Join key.
 */
function seasonalDropKey(boss, item) {
  const norm = (v) =>
    String(v || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
  return `${norm(boss)}||${norm(item)}`;
}

/**
 * Fetches a single player's WOM gains over the window and reduces them to per-boss kill counts and
 * total EHB gained. Never throws — returns null when the player is untracked or the call fails.
 *
 * @param {string} rsn Player RSN.
 * @param {string} startIso Window start (ISO).
 * @param {string} endIso Window end (ISO).
 * @param {Record<string, unknown>} env Worker env (WOM_API_KEY optional).
 * @returns {Promise<{ehb: number, bosses: Record<string, number>}|null>}
 */
const seasonalSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A shared pacer that spaces out request *starts* by a minimum interval and can be "penalized"
 * (pushing the next allowed start further into the future) when the upstream signals rate limiting.
 * Because every concurrent worker shares one pacer, a single 429 slows the entire batch down rather
 * than just the worker that hit it — the key safeguard against WOM rejecting requests.
 *
 * @param {number} minSpacingMs Minimum spacing between successive request starts.
 * @returns {{acquire: () => Promise<void>, penalize: (ms: number) => void}}
 */
function createWomPacer(minSpacingMs) {
  let nextStartAt = 0;
  return {
    async acquire() {
      const now = Date.now();
      const waitMs = Math.max(0, nextStartAt - now);
      nextStartAt = Math.max(now, nextStartAt) + minSpacingMs;
      if (waitMs > 0) await seasonalSleep(waitMs);
    },
    penalize(ms) {
      nextStartAt = Math.max(nextStartAt, Date.now() + ms);
    },
  };
}

/**
 * Fetches one player's WOM gains over the window and reduces them to per-boss kill counts and total
 * EHB. Uses the shared pacer to space starts; womGet retries a network error or 5xx once. Throws on
 * a 429 (or an open WOM breaker) so the whole compute stops; returns null when the player is
 * untracked or the call fails.
 *
 * @param {string} rsn Player RSN.
 * @param {string} startIso Window start (ISO).
 * @param {string} endIso Window end (ISO).
 * @param {Record<string, unknown>} env Worker env (WOM_API_KEY optional).
 * @param {{acquire: () => Promise<void>, penalize: (ms: number) => void}} [pacer] Shared pacer.
 * @returns {Promise<{ehb: number, bosses: Record<string, number>}|null>}
 */
async function fetchSeasonalWomGained(rsn, startIso, endIso, env, pacer) {
  const path = `/players/${encodeURIComponent(rsn)}/gained?startDate=${encodeURIComponent(startIso)}&endDate=${encodeURIComponent(endIso)}`;
  // A window that has already closed never changes, so its gains are kept for a week. An open
  // window ends at "now", which makes every path unique; caching it would only fill D1.
  const closed = Date.parse(endIso) < Date.now() - 60 * 60 * 1000;
  if (pacer) await pacer.acquire();
  const res = await womGet(env, path, {
    agent: 'Seasonal-Analytics',
    ttlMs: closed ? 7 * 24 * 60 * 60 * 1000 : 0,
    timeoutMs: 8000,
    retries: 1,
  });
  // WOM answered 429 or the shared breaker is open: stop, so a partial result is not cached.
  if (res.status === 429 || res.source === 'blocked')
    throw new Error('Wise Old Man rate limit; try again later');
  if (!res.ok || !res.data) return null;
  // WOM's /gained response nests everything under a top-level `data` key
  // (matching the profile endpoint's `gainedResult.data?.data?.…` reads).
  const gains = res.data?.data || {};
  const ehb = Number(gains?.computed?.ehb?.value?.gained || 0);
  const bosses = {};
  const src = gains?.bosses || {};
  for (const [metric, entry] of Object.entries(src)) {
    const gained = Number(entry?.kills?.gained || 0);
    if (gained > 0) bosses[metric] = gained;
  }
  return { ehb: Number.isFinite(ehb) ? ehb : 0, bosses };
}

/**
 * Runs `fn` over `items` with bounded concurrency, preserving input order in the result. Used to
 * fan out the per-member WOM calls without hammering WOM (or blowing the subrequest budget) all at
 * once.
 *
 * @template T, R
 * @param {T[]} items Inputs.
 * @param {number} concurrency Max in-flight calls.
 * @param {(item: T, index: number) => Promise<R>} fn Worker.
 * @returns {Promise<R[]>} Results aligned by index.
 */
async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length || 1));
  const runWorker = async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await fn(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, runWorker));
  return results;
}

/**
 * Computes the full seasonal analytics payload for an event: drops (approved sheet submissions +
 * catalog damage), boss/raid kill counts, and EHB gained (both from WOM over the event window).
 *
 * @param {object} event Active seasonal event row.
 * @param {Record<string, unknown>} env Worker env.
 * @param {{startIso?: string|null, endIso?: string|null}} [window] Optional window overrides. When
 *   omitted, defaults to the event's start -> now (capped at ends_at once the event has ended).
 * @returns {Promise<object>} Aggregated analytics dataset.
 */
async function computeSeasonalAnalytics(event, env, window = {}) {
  // Pull the live event window/name from the Google Sheet's event_config tab (event_start/event_end)
  // and merge it over the D1 row, so the analytics window tracks the sheet rather than a possibly
  // stale DB record. This mirrors how the /state endpoint resolves the runtime event.
  const [sheetConfig, sheetScore] = await Promise.all([
    fetchSheetEventConfig(event).catch(() => null),
    fetchSheetScoreboard(event).catch(() => null),
  ]);
  const runtimeEvent = mergeEventWithSheetRuntime(event, sheetConfig);

  // Window resolution: explicit override (from the tool's date pickers) wins; otherwise the sheet's
  // event window (start -> now, capped at event_end once the event has ended). Falls back to a
  // 14-day window when there's no parseable start.
  const startIso =
    window.startIso ||
    parseLooseDateToIso(runtimeEvent?.starts_at) ||
    new Date(Date.now() - 14 * 86400000).toISOString();
  const endsIso = parseLooseDateToIso(runtimeEvent?.ends_at);
  const nowIso = new Date().toISOString();
  const endIso =
    window.endIso || (endsIso && new Date(endsIso).getTime() < Date.now() ? endsIso : nowIso);

  const teamLabels = {
    team_a: sheetScore?.team_a_label || 'Team A',
    team_b: sheetScore?.team_b_label || 'Team B',
  };
  const resourceRows = await fetchSheetTabWithFallback(event, ['_resources', 'resources']).catch(
    () => [],
  );
  const resources = buildResourceImageLookup(resourceRows);

  const [subsA, subsB, catalog, roster] = await Promise.all([
    readTeamSheetSubmissions(event, 'team_a', resources).catch(() => []),
    readTeamSheetSubmissions(event, 'team_b', resources).catch(() => []),
    fetchSheetDropCatalog(event).catch(() => []),
    fetchSheetManualRoster(event, sheetScore).catch(() => []),
  ]);

  // ----- Drops (approved submissions) -----
  const dropValue = new Map();
  for (const row of catalog) {
    if (!row?.item_name) continue;
    dropValue.set(seasonalDropKey(row.boss_key, row.item_name), Number(row.base_damage) || 0);
  }

  const byItem = new Map();
  const byBoss = new Map();
  // Keyed by normalizeRsnKey so roster seeds and sheet submissions merge despite casing/spacing.
  const byPlayer = new Map();
  // Seed every roster member at 0 so drop leaderboards include non-submitters.
  for (const member of roster) {
    const rsn = String(member?.rsn || '').trim();
    const key = normalizeRsnKey(rsn);
    if (!key) continue;
    if (!byPlayer.has(key)) {
      byPlayer.set(key, {
        rsn,
        team_id: member.team_id === 'team_b' ? 'team_b' : 'team_a',
        count: 0,
        damage: 0,
      });
    }
  }
  const teamAgg = { team_a: { count: 0, damage: 0 }, team_b: { count: 0, damage: 0 } };
  let approved = 0;
  let pending = 0;
  for (const [teamId, subs] of [
    ['team_a', subsA],
    ['team_b', subsB],
  ]) {
    for (const s of subs) {
      const item = String(s.item_name || '').trim();
      const boss = String(s.boss_key || '').trim();
      const rsn = String(s.player_rsn || '').trim();
      if (!item && !rsn) continue;
      if (s.reviewed_status !== 'approved') {
        pending += 1;
        continue;
      }
      approved += 1;
      const dmg = dropValue.get(seasonalDropKey(boss, item)) || 0;
      teamAgg[teamId].count += 1;
      teamAgg[teamId].damage += dmg;

      const itemKey = `${boss}||${item}`;
      if (!byItem.has(itemKey)) {
        byItem.set(itemKey, { item, boss, count: 0, team_a: 0, team_b: 0, base_damage: dmg });
      }
      const itemAgg = byItem.get(itemKey);
      itemAgg.count += 1;
      itemAgg[teamId] += 1;

      if (!byBoss.has(boss)) byBoss.set(boss, { boss, count: 0, team_a: 0, team_b: 0, damage: 0 });
      const bossAgg = byBoss.get(boss);
      bossAgg.count += 1;
      bossAgg[teamId] += 1;
      bossAgg.damage += dmg;

      const playerKey = normalizeRsnKey(rsn);
      if (playerKey) {
        if (!byPlayer.has(playerKey)) {
          byPlayer.set(playerKey, { rsn, team_id: teamId, count: 0, damage: 0 });
        }
        const playerAgg = byPlayer.get(playerKey);
        playerAgg.count += 1;
        playerAgg.damage += dmg;
      }
    }
  }

  // ----- WOM boss KC + EHB over the window -----
  const rosterEntries = roster.map((r) => ({ rsn: r.rsn, team_id: r.team_id }));
  // One WOM call per roster member, so this is the most expensive thing the Worker does. It runs in
  // the background, one at a time, with starts at least 700ms apart; results are cached for hours
  // (see SEASONAL_ANALYTICS_CACHE_TTL_MS) and a closed window's gains for a week.
  const pacer = createWomPacer(700);
  const womResults = await mapWithConcurrency(rosterEntries, 1, (member) =>
    fetchSeasonalWomGained(member.rsn, startIso, endIso, env, pacer),
  );

  const kcByBoss = new Map();
  const kcByPlayer = [];
  const kcByTeam = { team_a: 0, team_b: 0 };
  const ehbByTeam = { team_a: 0, team_b: 0 };
  const ehbPlayers = [];
  let totalKills = 0;
  let totalEhb = 0;
  let participated = 0;
  let womTracked = 0;
  rosterEntries.forEach((member, idx) => {
    const gained = womResults[idx];
    if (!gained) return;
    womTracked += 1;
    let playerKills = 0;
    for (const [metric, kills] of Object.entries(gained.bosses)) {
      totalKills += kills;
      playerKills += kills;
      if (member.team_id === 'team_a' || member.team_id === 'team_b')
        kcByTeam[member.team_id] += kills;
      if (!kcByBoss.has(metric)) {
        const type = classifySeasonalBossType(metric);
        kcByBoss.set(metric, {
          metric,
          name: titleizeWomMetric(metric),
          kills: 0,
          is_raid: type === 'raid',
          type,
        });
      }
      kcByBoss.get(metric).kills += kills;
    }
    // Include 0-kill members so the kill leaderboard covers the full WOM-tracked roster.
    kcByPlayer.push({ rsn: member.rsn, team_id: member.team_id, kills: playerKills });
    totalEhb += gained.ehb;
    if (member.team_id === 'team_a' || member.team_id === 'team_b')
      ehbByTeam[member.team_id] += gained.ehb;
    ehbPlayers.push({
      rsn: member.rsn,
      team_id: member.team_id,
      ehb: Number(gained.ehb.toFixed(3)),
    });
    if (gained.ehb >= 0.05) participated += 1;
  });

  const bossList = [...kcByBoss.values()].sort((a, b) => b.kills - a.kills);
  const round1 = (n) => Number(Number(n || 0).toFixed(1));

  return {
    meta: {
      event_id: event.id,
      event_name: runtimeEvent.name,
      window_start: startIso,
      window_end: endIso,
      generated_at: new Date().toISOString(),
      roster_count: rosterEntries.length,
      wom_tracked: womTracked,
      team_labels: teamLabels,
    },
    teams: [
      {
        team_id: 'team_a',
        label: teamLabels.team_a,
        roster: rosterEntries.filter((r) => r.team_id === 'team_a').length,
        drops: teamAgg.team_a.count,
        damage: teamAgg.team_a.damage,
        kills: kcByTeam.team_a,
        ehb: round1(ehbByTeam.team_a),
      },
      {
        team_id: 'team_b',
        label: teamLabels.team_b,
        roster: rosterEntries.filter((r) => r.team_id === 'team_b').length,
        drops: teamAgg.team_b.count,
        damage: teamAgg.team_b.damage,
        kills: kcByTeam.team_b,
        ehb: round1(ehbByTeam.team_b),
      },
    ],
    drops: {
      approved,
      pending,
      total_damage: teamAgg.team_a.damage + teamAgg.team_b.damage,
      by_item: [...byItem.values()].sort((a, b) => b.count - a.count),
      by_boss: [...byBoss.values()].sort((a, b) => b.count - a.count),
      by_player: [...byPlayer.values()].sort((a, b) => b.count - a.count),
    },
    kc: {
      total_kills: totalKills,
      by_boss: bossList,
      raids: bossList.filter((b) => b.is_raid),
      by_player: kcByPlayer.sort((a, b) => b.kills - a.kills),
      by_team: kcByTeam,
    },
    ehb: {
      total_gained: round1(totalEhb),
      by_team: { team_a: round1(ehbByTeam.team_a), team_b: round1(ehbByTeam.team_b) },
      participated,
      wom_tracked: womTracked,
      by_player: ehbPlayers.sort((a, b) => b.ehb - a.ehb),
    },
  };
}
