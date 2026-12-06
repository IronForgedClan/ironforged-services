/**
 * The member-facing seasonal event board. "Seasonal read" is requireSeasonalReadAccess: public, but
 * an admiral-scoped event needs admiral+ or is_seasonal_team_member and an ended event needs sign-in.
 * - GET /clan/seasonal-event/state, /drop-catalog, /roster: seasonal read
 * - GET /clan/seasonal-event/submissions/team: signed in + seasonal read; another team needs admiral+ or an ended event
 * - GET /clan/seasonal-event/analytics: signed in + seasonal read; custom windows and ?refresh=1 need admiral+ or seasonal staff
 * - POST /clan/seasonal-event/submit-drop: signed in
 */

import { json, error } from '../../utils/response.js';
import { getAuthUser, getUserPermissions } from '../../utils/auth.js';
import { viewerHasAdmiralPlusAccess } from '../../lib/staffRank.js';
import {
  catalogAllowsDrop,
  submitSeasonalDrop,
  validateScreenshot,
} from '../../lib/seasonalDropSubmit.js';
import { resolveSubmitCatalog } from '../../lib/dropCatalog.js';
import { loadDropInboxConfig } from '../../lib/dropInboxConfig.js';
import { canManageSeasonalIntegration, normalizeRsnKey } from './shared.js';
import { parseLooseDateToIso } from './sheets.js';
import {
  getActiveSeasonalEvent,
  isSeasonalEventEndedByHp,
  requireSeasonalReadAccess,
} from './seasonalEvent.js';
import {
  readTeamSheetSubmissions,
  fetchSheetScoreboard,
  mergeEventWithSheetRuntime,
  fetchSheetEventConfig,
  fetchSheetDropCatalog,
  buildViewerRosterKeys,
  rosterEntryMatchesViewer,
  fetchSheetManualRoster,
  fetchSheetTabWithFallback,
  buildResourceImageLookup,
} from './seasonalSheet.js';
import {
  SEASONAL_ANALYTICS_CACHE_TTL_MS,
  SEASONAL_ANALYTICS_MIN_REFRESH_MS,
  seasonalAnalyticsCache,
  readSeasonalAnalyticsFromD1,
  ensureSeasonalAnalyticsCompute,
} from './seasonalAnalytics.js';

/**
 * Enriches sheet roster entries with Discord/clan identity: display name, clan rank, avatar, and a
 * prospect flag. Cross-references clan_members (EVENT_TRACK_DB) and the users/rbac tables
 * (AUTH_DB) by RSN and Discord id. All lookups are non-fatal, degrading to the base entry.
 *
 * @param {Array<object>} rosterRows Roster entries (each with at least an rsn).
 * @param {D1Database} db The EVENT_TRACK_DB binding.
 * @param {Record<string, any>} env Worker env (provides AUTH_DB).
 * @returns {Promise<Array<object>>} Roster entries with identity fields merged in.
 */
async function enrichRosterMembers(rosterRows, db, env) {
  const clanRows = await db
    .prepare('SELECT discord_id, rsn, display_name, rank FROM clan_members WHERE is_active = 1')
    .all()
    .catch(() => ({ results: [] }));
  const authRows = await env.AUTH_DB.prepare(
    'SELECT discord_id, username, global_name, avatar, rsn FROM users WHERE is_banned = 0',
  )
    .all()
    .catch(() => ({ results: [] }));
  // Prospects are tracked via the `prospect` RBAC role (not clan_members.rank), so pull the
  // full set once and flag matching roster members below. Non-fatal on failure.
  const prospectRows = await env.AUTH_DB.prepare(
    "SELECT discord_id FROM rbac_user_roles WHERE role_id = 'prospect'",
  )
    .all()
    .catch(() => ({ results: [] }));
  const prospectDiscordIds = new Set(
    (prospectRows.results || []).map((row) => String(row?.discord_id || '').trim()).filter(Boolean),
  );

  const clanByRsn = new Map();
  for (const row of clanRows.results || []) {
    const key = normalizeRsnKey(row?.rsn);
    if (key) clanByRsn.set(key, row);
  }
  const authByDiscord = new Map();
  const authByRsn = new Map();
  for (const row of authRows.results || []) {
    if (row?.discord_id) authByDiscord.set(String(row.discord_id), row);
    const key = normalizeRsnKey(row?.rsn);
    if (key) authByRsn.set(key, row);
  }

  return (rosterRows || []).map((entry) => {
    const rsnKey = normalizeRsnKey(entry.rsn);
    const clan = rsnKey ? clanByRsn.get(rsnKey) : null;
    const auth = clan?.discord_id
      ? authByDiscord.get(String(clan.discord_id)) || (rsnKey ? authByRsn.get(rsnKey) : null)
      : rsnKey
        ? authByRsn.get(rsnKey)
        : null;
    const discordId = String(clan?.discord_id || auth?.discord_id || '').trim() || null;
    return {
      ...entry,
      discord_id: discordId,
      display_name:
        String(
          clan?.display_name || auth?.global_name || auth?.username || entry.rsn || '',
        ).trim() || null,
      clan_rank: String(clan?.rank || '').trim() || null,
      avatar: String(auth?.avatar || '').trim() || null,
      global_name: String(auth?.global_name || '').trim() || null,
      username: String(auth?.username || '').trim() || null,
      is_prospect: discordId ? prospectDiscordIds.has(discordId) : false,
    };
  });
}

/** Seasonal event board, roster, analytics and drop-submit routes. Returns null when no route here matches. */
export async function handleSeasonalBoardRoutes(request, env, url) {
  const { method } = request;
  const db = env.EVENT_TRACK_DB;

  if (method === 'GET' && url.pathname === '/clan/seasonal-event/state') {
    const event = await getActiveSeasonalEvent(db);
    if (!event) return json({ event: null, teams: [], winner: null });
    const access = await requireSeasonalReadAccess(request, env, event, db);
    if (!access.allowed) return error(access.message, access.status);

    const [sheetScore, sheetEventConfig] = await Promise.all([
      fetchSheetScoreboard(event).catch(() => null),
      fetchSheetEventConfig(event).catch(() => null),
    ]);
    const runtimeEvent = mergeEventWithSheetRuntime(event, sheetEventConfig);
    const teamADmg = sheetScore
      ? Number(sheetScore.team_a_damage)
      : Number(runtimeEvent.team_a_damage);
    const teamBDmg = sheetScore
      ? Number(sheetScore.team_b_damage)
      : Number(runtimeEvent.team_b_damage);
    const safeDmgA = Number.isFinite(teamADmg) ? Math.max(0, teamADmg) : 0;
    const safeDmgB = Number.isFinite(teamBDmg) ? Math.max(0, teamBDmg) : 0;

    // Shared max-HP fallback: scoreboard titan_max_hp column if present, else the D1-configured
    // value, else 1M. Used when a titan has no explicit per-team starting health.
    const sheetMaxHp =
      sheetScore && Number(sheetScore.titan_max_hp) > 0 ? Number(sheetScore.titan_max_hp) : 0;
    const dbMaxHp = Number(runtimeEvent.titan_max_hp) > 0 ? Number(runtimeEvent.titan_max_hp) : 0;
    const fallbackMaxHp = sheetMaxHp || dbMaxHp || 1000000;

    // Per-titan starting health from the scoreboard's team_a/b_starting_health columns, each falling
    // back to the shared max when its column is absent.
    const teamAMaxHp =
      sheetScore && Number(sheetScore.team_a_starting_health) > 0
        ? Number(sheetScore.team_a_starting_health)
        : fallbackMaxHp;
    const teamBMaxHp =
      sheetScore && Number(sheetScore.team_b_starting_health) > 0
        ? Number(sheetScore.team_b_starting_health)
        : fallbackMaxHp;

    // Each titan's remaining HP is its own starting health minus the OPPOSING team's cumulative
    // damage (team A's drops damage team B's titan and vice versa — this matches the scoreboard's
    // team_x_hp convention and the winner check below). We derive it rather than trusting the sheet's
    // team_x_hp columns, which are hand-maintained formulas that silently drift when a max changes.
    const teamAHp = Math.max(0, Math.min(teamAMaxHp, teamAMaxHp - safeDmgB));
    const teamBHp = Math.max(0, Math.min(teamBMaxHp, teamBMaxHp - safeDmgA));
    // Kept for backward compatibility (older clients read a single titan_max_hp).
    const titanMaxHp = Math.max(teamAMaxHp, teamBMaxHp);
    const winner =
      String(sheetScore?.winner || '').trim() ||
      (teamAHp <= 0 ? 'team_b' : teamBHp <= 0 ? 'team_a' : null);

    return json({
      event: {
        id: runtimeEvent.id,
        name: runtimeEvent.name,
        status: String(sheetScore?.status || runtimeEvent.status),
        starts_at: runtimeEvent.starts_at,
        ends_at: runtimeEvent.ends_at,
        titan_max_hp: titanMaxHp,
        team_a_max_hp: teamAMaxHp,
        team_b_max_hp: teamBMaxHp,
        team_a_hp: teamAHp,
        team_b_hp: teamBHp,
        team_a_hp_pct: teamAMaxHp > 0 ? teamAHp / teamAMaxHp : 0,
        team_b_hp_pct: teamBMaxHp > 0 ? teamBHp / teamBMaxHp : 0,
        team_a_damage: teamADmg,
        team_b_damage: teamBDmg,
        greenlog_enabled: Number(runtimeEvent.enable_greenlog_bonus || 0) === 1,
        sheet_source: sheetScore ? 1 : 0,
        event_config_source: sheetEventConfig ? 1 : 0,
      },
      // Team labels come from the scoreboard tab (source of truth).
      teams: [
        { team_id: 'team_a', label: sheetScore?.team_a_label || 'Team A' },
        { team_id: 'team_b', label: sheetScore?.team_b_label || 'Team B' },
      ],
      milestones: [],
      milestone_awards: [],
      greenlog_awards: [],
      active_captain_abilities: [],
      winner,
    });
  }

  // GET /clan/seasonal-event/drop-catalog - boss/drop -> bonus damage reference (shared by both teams)
  if (method === 'GET' && url.pathname === '/clan/seasonal-event/drop-catalog') {
    const event = await getActiveSeasonalEvent(db);
    if (!event) return json({ items: [] });
    const access = await requireSeasonalReadAccess(request, env, event, db);
    if (!access.allowed) return error(access.message, access.status);
    const items = await fetchSheetDropCatalog(event).catch(() => []);
    return json({ items });
  }

  // GET /clan/seasonal-event/roster - team roster from sheet (manual_roster is source of truth)
  if (method === 'GET' && url.pathname === '/clan/seasonal-event/roster') {
    const event = await getActiveSeasonalEvent(db);
    if (!event) return json({ event_id: null, teams: [], viewer_team_id: null });
    const access = await requireSeasonalReadAccess(request, env, event, db);
    if (!access.allowed) return error(access.message, access.status);

    const sheetScore = await fetchSheetScoreboard(event).catch(() => null);
    const rawRoster = await fetchSheetManualRoster(event, sheetScore).catch(() => []);
    const roster = await enrichRosterMembers(rawRoster, db, env);
    const byTeam = { team_a: [], team_b: [] };
    for (const row of roster) {
      if (row.team_id === 'team_a' || row.team_id === 'team_b') byTeam[row.team_id].push(row);
    }

    const teamALabel = sheetScore?.team_a_label || 'Team A';
    const teamBLabel = sheetScore?.team_b_label || 'Team B';

    let viewerTeamId = null;
    const viewer = await getAuthUser(request, env);
    if (viewer) {
      const candidateRsns = await buildViewerRosterKeys(viewer, db);
      for (const entry of roster) {
        if (!rosterEntryMatchesViewer(entry, candidateRsns)) continue;
        viewerTeamId = entry.team_id;
        break;
      }
    }

    return json({
      event_id: event.id,
      teams: [
        { team_id: 'team_a', label: teamALabel, members: byTeam.team_a },
        { team_id: 'team_b', label: teamBLabel, members: byTeam.team_b },
      ],
      viewer_team_id: viewerTeamId,
    });
  }

  // GET /clan/seasonal-event/submissions/team - show all submissions for a team
  if (method === 'GET' && url.pathname === '/clan/seasonal-event/submissions/team') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const event = await getActiveSeasonalEvent(db);
    if (!event) return json({ event_id: null, team_id: null, submissions: [] });
    const access = await requireSeasonalReadAccess(request, env, event, db);
    if (!access.allowed) return error(access.message, access.status);

    const sheetScore = await fetchSheetScoreboard(event).catch(() => null);
    const [rawRoster, resourceRows] = await Promise.all([
      fetchSheetManualRoster(event, sheetScore).catch(() => []),
      fetchSheetTabWithFallback(event, ['_resources', 'resources']),
    ]);
    // Cross-team access (?team=team_a|team_b):
    // - admiral+ may request either team during the live event
    // - once the event has concluded, any seasonal reader may request either team (Results page)
    // Everyone else is limited to their own roster team.
    const requestedTeam = String(url.searchParams.get('team') || '').trim();
    const wantsSpecificTeam = requestedTeam === 'team_a' || requestedTeam === 'team_b';
    // Concluded = a titan reached 0 HP (same rule as Results access). Ignore ends_at.
    const eventConcluded = isSeasonalEventEndedByHp(event, sheetScore);
    let teamId;
    if (wantsSpecificTeam && (eventConcluded || (await viewerHasAdmiralPlusAccess(user, env)))) {
      teamId = requestedTeam;
    } else {
      const candidateRsns = await buildViewerRosterKeys(user, db);
      const rosterMatch = rawRoster.find((entry) => rosterEntryMatchesViewer(entry, candidateRsns));
      if (!rosterMatch?.team_id || !['team_a', 'team_b'].includes(rosterMatch.team_id)) {
        return error('You are not on a seasonal team roster', 403);
      }
      teamId = rosterMatch.team_id;
    }
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 2000), 1), 2000);

    // Source of truth is the per-team sheet tab (submissions_team_a / submissions_team_b).
    const resources = buildResourceImageLookup(resourceRows);
    const allSubmissions = await readTeamSheetSubmissions(event, teamId, resources);
    // Rows are appended oldest-first, so take the TAIL to return the most recent `limit`
    // submissions (a head slice would hide the newest ones once a team passes `limit` rows).
    const submissions = allSubmissions.slice(-limit);
    // Counts reflect the full set, not just the returned window.
    const counts = {
      approved: allSubmissions.filter((s) => s.reviewed_status === 'approved').length,
      pending: allSubmissions.filter((s) => s.reviewed_status !== 'approved').length,
    };
    return json({ event_id: event.id, team_id: teamId, submissions, counts });
  }

  // GET /clan/seasonal-event/analytics - aggregated boss/raid KC (WOM), drops, and EHB for the
  // whole event. Used by the member-facing post-event Results overview and the staff
  // "Seasonal Breakdown" tool. Heavy (one WOM /gained call per roster member), so the full
  // payload is cached in-isolate for a few minutes and shared across viewers.
  // Auth: signed-in + same seasonal visibility scope as /state (member or admiral+).
  // Pass ?refresh=1 to force a recompute (staff tools).
  if (method === 'GET' && url.pathname === '/clan/seasonal-event/analytics') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    const event = await getActiveSeasonalEvent(db);
    if (!event) return json({ event: null });
    const access = await requireSeasonalReadAccess(request, env, event, db);
    if (!access.allowed) return error(access.message, access.status);

    // Optional window overrides (?start=&end=) let staff give WOM the exact range to parse. Each
    // distinct window is a roster-wide WOM fan-out, so only staff may set them (or ?refresh=1);
    // everyone else gets the default window. The cache keys on the parsed dates, not raw strings.
    const isStaff =
      (await viewerHasAdmiralPlusAccess(user, env)) ||
      canManageSeasonalIntegration(env, user, await getUserPermissions(user.discord_id, env));
    const startParam = isStaff ? String(url.searchParams.get('start') || '').trim() : '';
    const endParam = isStaff ? String(url.searchParams.get('end') || '').trim() : '';
    const startIso = startParam ? parseLooseDateToIso(startParam) : null;
    const endIso = endParam ? parseLooseDateToIso(endParam) : null;
    if (startParam && !startIso) return error('Invalid start date', 400);
    if (endParam && !endIso) return error('Invalid end date', 400);
    if (startIso && endIso && new Date(startIso).getTime() >= new Date(endIso).getTime()) {
      return error('start must be before end', 400);
    }
    const cacheKey = `${event.id}|${startIso || ''}|${endIso || ''}`;

    const nowMs = Date.now();
    const refresh = isStaff && url.searchParams.get('refresh') === '1';

    // The compute is heavy (one paced WOM call per roster member, ~90s at WOM's 100/min limit), so
    // it NEVER runs on the request path. Layered cache: (1) in-isolate memory, (2) durable D1
    // snapshot (survives isolate churn; warmed by the cron), else (3) launch a background compute
    // and answer `computing` (or serve stale) while the client polls.
    let entry = seasonalAnalyticsCache.get(cacheKey);

    // Backfill the in-isolate cache from D1 on a cold isolate.
    if (!entry?.data) {
      const persisted = await readSeasonalAnalyticsFromD1(db, cacheKey);
      if (persisted?.data) {
        entry = { data: persisted.data, ts: persisted.ts, inflight: entry?.inflight || null };
        seasonalAnalyticsCache.set(cacheKey, entry);
      }
    }

    const ageMs = entry?.ts ? nowMs - entry.ts : Infinity;
    const isFresh = !!entry?.data && ageMs < SEASONAL_ANALYTICS_CACHE_TTL_MS;

    // Fresh (and not a forced refresh) -> serve immediately, no background work.
    const refreshAllowed = refresh && ageMs >= SEASONAL_ANALYTICS_MIN_REFRESH_MS;
    if (entry?.data && isFresh && !refreshAllowed) {
      return json({ status: 'ready', ...entry.data, cached: true, cache_age_ms: ageMs });
    }

    // Otherwise ensure a background refresh is running.
    ensureSeasonalAnalyticsCompute(db, event, env, cacheKey, { startIso, endIso });

    // Serve stale data immediately if we have any (flagged so the UI keeps polling for fresh);
    // otherwise tell the client we're still computing.
    if (entry?.data) {
      return json({
        status: 'ready',
        ...entry.data,
        cached: true,
        stale: true,
        cache_age_ms: ageMs,
      });
    }
    return json({ status: 'computing' });
  }

  // POST /clan/seasonal-event/submit-drop — website notable-drop submit. Catalog and
  // relay URLs come from D1 (`drop_catalog` + `drop_inbox.*` config), not the Titans sheet.
  if (method === 'POST' && url.pathname === '/clan/seasonal-event/submit-drop') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    const inboxConfig = await loadDropInboxConfig(db);

    let form;
    try {
      form = await request.formData();
    } catch {
      return error('Expected multipart/form-data with a screenshot', 400);
    }

    const boss = String(form.get('boss') || '').trim();
    const item = String(form.get('item') || '').trim();
    const notes = String(form.get('notes') || '').trim();
    const screenshot = form.get('screenshot');

    if (!boss) return error('boss is required', 400);
    if (!item) return error('item is required', 400);
    const screenshotError = validateScreenshot(screenshot, { requireImageType: true });
    if (screenshotError) return error(screenshotError, screenshotError.includes('8MB') ? 413 : 400);

    const submittedBy = user.username
      ? `${user.username} (${user.discord_id})`
      : String(user.discord_id || 'unknown');
    const member = await db
      .prepare('SELECT rsn FROM clan_members WHERE discord_id = ?')
      .bind(user.discord_id)
      .first()
      .catch(() => null);
    const submitterRsn = String(member?.rsn || user.rsn || user.username || '').trim();

    const liveCatalog = await resolveSubmitCatalog(db);
    if (!liveCatalog.items.length) {
      return error('Drop catalog is unavailable', 503);
    }
    if (!catalogAllowsDrop(liveCatalog.items, boss, item)) {
      return error('boss/item is not in the drop catalog', 400);
    }

    const result = await submitSeasonalDrop(env, db, {
      inboxConfig,
      boss,
      item,
      notes,
      screenshot,
      submitterRsn,
      submittedBy,
      submittedByDiscordId: String(user.discord_id || ''),
      teamLabel: 'Unassigned',
      source: 'web',
    });
    return json(result.body, result.status);
  }

  // DELETE /clan/member/:discordId - Delete clan member

  return null;
}
