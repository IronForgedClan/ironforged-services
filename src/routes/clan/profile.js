/**
 * The site's player profile: Iron Forged points and ingots plus WOM BOTW/SOTW standings.
 * - GET /clan/profile/:rsn: public
 * - POST /clan/profile/:rsn/sync-points, POST /clan/profile/:rsn/sync-ingots: signed in (cooldown per member)
 */

import { json, error } from '../../utils/response.js';
import { getAuthUser } from '../../utils/auth.js';
import { auditUser } from '../../lib/audit.js';
import { WOM_GROUP_ID, womGet } from '../../lib/wom.js';
import { rankIconUrl } from '../../lib/media.js';
import { normalizeRankIconKey, normalizeRsnKey } from './shared.js';

/** Profile enrichment from WOM is shared across viewers for this long. */
const PROFILE_WOM_TTL_MS = 15 * 60 * 1000;
/** A finished competition's leaderboard does not change. */
const PROFILE_WOM_FINISHED_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Detects whether a competition title is clan BOTW/SOTW.
 *
 * @param {string} title
 * @returns {'BOTW'|'SOTW'|null}
 */
function getBotwSotwKindFromTitle(title) {
  const normalized = String(title || '')
    .trim()
    .toUpperCase();
  if (/\bBOTW\b/.test(normalized) || normalized.includes('BOSS OF THE WEEK')) return 'BOTW';
  if (/\bSOTW\b/.test(normalized) || normalized.includes('SKILL OF THE WEEK')) return 'SOTW';
  return null;
}

/**
 * One player's BOTW/SOTW standings, read from the group's competition list and each
 * competition's leaderboard instead of WOM's per-player standings endpoints (which took up to
 * 28 s each on WOM's side). The list and leaderboards are the same cached paths the BOTW/SOTW
 * page uses, so once warm a profile view costs WOM nothing here.
 *
 * @param {Record<string, unknown>} env
 * @param {string} rsn
 * @param {number} finishedWithinDays
 * @returns {Promise<{ ongoing: Array<object>, finished: Array<object> }>}
 */
async function loadProfileCompetitionStandings(env, rsn, finishedWithinDays) {
  const out = { ongoing: [], finished: [] };
  const key = normalizeRsnKey(rsn);
  if (!key) return out;
  const list = await womGet(env, `/groups/${WOM_GROUP_ID}/competitions?limit=100`, {
    agent: 'Profile',
    ttlMs: PROFILE_WOM_TTL_MS,
    timeoutMs: 3500,
  });
  if (!list.ok || !Array.isArray(list.data)) return out;

  const now = Date.now();
  const cutoff = now - finishedWithinDays * 24 * 60 * 60 * 1000;
  const relevant = list.data.filter((c) => {
    if (!getBotwSotwKindFromTitle(c?.title)) return false;
    const starts = Date.parse(c?.startsAt || '');
    const ends = Date.parse(c?.endsAt || '');
    return Number.isFinite(starts) && Number.isFinite(ends) && starts <= now && ends >= cutoff;
  });

  await Promise.all(
    relevant.map(async (c) => {
      const ended = Date.parse(c.endsAt) < now;
      const detail = await womGet(env, `/competitions/${Number(c.id)}`, {
        agent: 'Profile',
        ttlMs: ended ? PROFILE_WOM_FINISHED_TTL_MS : PROFILE_WOM_TTL_MS,
        timeoutMs: 8000,
      });
      const participations = Array.isArray(detail.data?.participations)
        ? detail.data.participations
        : [];
      // WOM returns the leaderboard sorted by gained, highest first.
      const index = participations.findIndex(
        (p) =>
          normalizeRsnKey(p?.player?.displayName || '') === key ||
          normalizeRsnKey(p?.player?.username || '') === key,
      );
      if (index < 0) return;
      const { participations: _all, ...competition } = detail.data;
      out[ended ? 'finished' : 'ongoing'].push({
        competition,
        progress: participations[index].progress,
        rank: index + 1,
      });
    }),
  );
  return out;
}

/**
 * Maps WOM player competition standings into the profile `CompetitionData` shape.
 * Keeps Iron Forged group BOTW/SOTW only; ongoing first, then recently finished.
 *
 * @param {unknown} ongoingStandings
 * @param {unknown} finishedStandings
 * @param {{ groupId?: number|string, finishedWithinDays?: number, limit?: number }} [opts]
 * @returns {Array<object>}
 */
function mapProfileBotwSotwCompetitions(ongoingStandings, finishedStandings, opts = {}) {
  const groupId = Number(opts.groupId || WOM_GROUP_ID);
  const finishedWithinDays =
    Number(opts.finishedWithinDays) > 0 ? Number(opts.finishedWithinDays) : 14;
  const limit = Number(opts.limit) > 0 ? Number(opts.limit) : 8;
  const finishedCutoffMs = Date.now() - finishedWithinDays * 24 * 60 * 60 * 1000;

  /**
   * @param {unknown} rows
   * @param {'ongoing'|'finished'} status
   */
  const collect = (rows, status) => {
    if (!Array.isArray(rows)) return [];
    const out = [];
    for (const row of rows) {
      const competition = row?.competition || row;
      if (!competition || typeof competition !== 'object') continue;
      const compGroupId = Number(competition.groupId ?? competition.group?.id ?? NaN);
      if (Number.isFinite(groupId) && Number.isFinite(compGroupId) && compGroupId !== groupId) {
        continue;
      }
      const kind = getBotwSotwKindFromTitle(competition.title);
      if (!kind) continue;
      const endsAt = String(competition.endsAt || '');
      const endsMs = Date.parse(endsAt);
      if (status === 'finished') {
        if (!Number.isFinite(endsMs) || endsMs < finishedCutoffMs || endsMs > Date.now()) continue;
      }
      const gainedRaw = row?.progress?.gained ?? row?.score;
      const gained = Number(gainedRaw);
      const rankRaw = row?.rank;
      const rank = Number.isFinite(Number(rankRaw)) && Number(rankRaw) > 0 ? Number(rankRaw) : null;
      out.push({
        id: Number(competition.id) || 0,
        title: String(competition.title || '').trim() || kind,
        metric: String(competition.metric || '').trim() || 'unknown',
        competitionType: kind,
        startsAt: String(competition.startsAt || ''),
        endsAt,
        rank,
        gained: Number.isFinite(gained) ? gained : 0,
        gainedLabel: kind === 'BOTW' ? 'KC' : 'XP',
        totalParticipants: Number(competition.participantCount) || 0,
        _status: status,
        _endsMs: Number.isFinite(endsMs) ? endsMs : 0,
      });
    }
    return out;
  };

  const merged = [
    ...collect(ongoingStandings, 'ongoing'),
    ...collect(finishedStandings, 'finished'),
  ];
  const seen = new Set();
  const unique = [];
  for (const row of merged) {
    if (!row.id || seen.has(row.id)) continue;
    seen.add(row.id);
    unique.push(row);
  }
  unique.sort((a, b) => {
    if (a._status !== b._status) return a._status === 'ongoing' ? -1 : 1;
    return (b._endsMs || 0) - (a._endsMs || 0);
  });
  return unique.slice(0, limit).map(({ _status, _endsMs, ...rest }) => rest);
}

/**
 * Empty clan-points payload when Iron Forged mirror data is unavailable.
 *
 * @returns {{ total: number, breakdown: { skills: number, bosses: number, clues: number }, details: { skills: object, bosses: object, clues: object } }}
 */
function emptyClanPointDetails() {
  return {
    total: 0,
    breakdown: { skills: 0, bosses: 0, clues: 0 },
    details: { skills: {}, bosses: {}, clues: {} },
  };
}

/** Player profile routes. Returns null when no route here matches. */
export async function handleProfileRoutes(request, env, url) {
  const { method } = request;
  const db = env.EVENT_TRACK_DB;

  // =========================================================================
  // PROFILE (IF points + WOM enrichment)
  // =========================================================================

  // POST /clan/profile/:rsn/sync-points — pull one member's IF score + breakdown into D1.
  // Access: any authenticated user (same gate as viewing a profile). Short cooldown in the
  // mirror helper keeps the IF score routes under their 30 req/min budgets.
  if (method === 'POST' && url.pathname.match(/^\/clan\/profile\/[^/]+\/sync-points$/)) {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    const parts = url.pathname.split('/');
    const rsn = decodeURIComponent(parts[parts.length - 2] || '');
    if (!rsn) return error('RSN is required', 400);

    try {
      const member = await db
        .prepare(
          'SELECT discord_id FROM clan_members WHERE rsn = ? COLLATE NOCASE OR display_name = ? COLLATE NOCASE LIMIT 1',
        )
        .bind(rsn, rsn)
        .first();

      let discordId = member?.discord_id ? String(member.discord_id) : null;
      if (!discordId) {
        try {
          const authUser = await env.AUTH_DB.prepare(
            'SELECT discord_id FROM users WHERE rsn = ? COLLATE NOCASE LIMIT 1',
          )
            .bind(rsn)
            .first();
          discordId = authUser?.discord_id ? String(authUser.discord_id) : null;
        } catch {
          discordId = null;
        }
      }

      const { syncIronforgedPointsForMember } = await import('../../lib/ironforgedMirror.js');
      const { mapIronforgedBreakdownToPoints } =
        await import('../../lib/ironforgedBreakdownPoints.js');
      const result = await syncIronforgedPointsForMember(env, db, { discordId, rsn });
      if (!result.ok) {
        return error(result.error || 'Failed to sync clan points', result.status || 502);
      }

      let pointDetails = emptyClanPointDetails();
      let pointsSource = 'unavailable';
      const mirroredTotal = result.breakdown?.total_points ?? result.score?.total_points ?? null;
      const mapped = mapIronforgedBreakdownToPoints(result.breakdown?.data);
      if (mapped) {
        if (mirroredTotal != null && Number.isFinite(Number(mirroredTotal))) {
          mapped.total = Math.floor(Number(mirroredTotal));
        }
        pointDetails = mapped;
        pointsSource = 'ironforged';
      } else if (mirroredTotal != null && Number.isFinite(Number(mirroredTotal))) {
        pointDetails = {
          ...emptyClanPointDetails(),
          total: Math.floor(Number(mirroredTotal)),
        };
        pointsSource = 'ironforged';
      }

      await auditUser(
        env,
        user,
        'profile_sync_points',
        { rsn, skipped: Boolean(result.skipped), reason: result.reason || null },
        request,
      );
      return json({
        success: true,
        skipped: Boolean(result.skipped),
        reason: result.reason || null,
        points: pointDetails,
        points_source: pointsSource,
        ironforged_mirror: {
          score: result.score,
          breakdown: result.breakdown,
        },
      });
    } catch (err) {
      return error(err.message || 'Failed to sync clan points', 500);
    }
  }

  // POST /clan/profile/:rsn/sync-ingots — pull one member's clan ingots from Iron Forged into D1.
  // Access: any authenticated user (same gate as viewing a profile). Short cooldown in the
  // mirror helper keeps the IF ingots route under its 30 req/min budget.
  if (method === 'POST' && url.pathname.match(/^\/clan\/profile\/[^/]+\/sync-ingots$/)) {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    const parts = url.pathname.split('/');
    const rsn = decodeURIComponent(parts[parts.length - 2] || '');
    if (!rsn) return error('RSN is required', 400);

    try {
      const member = await db
        .prepare(
          'SELECT discord_id FROM clan_members WHERE rsn = ? COLLATE NOCASE OR display_name = ? COLLATE NOCASE LIMIT 1',
        )
        .bind(rsn, rsn)
        .first();

      let discordId = member?.discord_id ? String(member.discord_id) : null;
      if (!discordId) {
        try {
          const authUser = await env.AUTH_DB.prepare(
            'SELECT discord_id FROM users WHERE rsn = ? COLLATE NOCASE LIMIT 1',
          )
            .bind(rsn)
            .first();
          discordId = authUser?.discord_id ? String(authUser.discord_id) : null;
        } catch {
          discordId = null;
        }
      }

      const { syncIronforgedIngotsForMember } = await import('../../lib/ironforgedMirror.js');
      const result = await syncIronforgedIngotsForMember(env, db, { discordId, rsn });
      if (!result.ok) {
        return error(result.error || 'Failed to sync clan ingots', result.status || 502);
      }
      await auditUser(
        env,
        user,
        'profile_sync_ingots',
        { rsn, skipped: Boolean(result.skipped), reason: result.reason || null },
        request,
      );
      return json({
        success: true,
        skipped: Boolean(result.skipped),
        reason: result.reason || null,
        ingots: result.ingots,
      });
    } catch (err) {
      return error(err.message || 'Failed to sync clan ingots', 500);
    }
  }

  // GET /clan/profile/:rsn - Get player profile with calculated points
  if (method === 'GET' && url.pathname.match(/^\/clan\/profile\/[^/]+$/)) {
    const rsn = decodeURIComponent(url.pathname.split('/').pop());
    const forceRefresh = url.searchParams.get('refresh') === 'true';

    try {
      // WOM is enrichment only (combat / activity / competitions). Clan points come from the
      // Iron Forged D1 mirror below. Each call is cached per RSN (womGet), so repeat views and
      // refreshes within the ttl cost WOM nothing. Tight timeouts keep a slow WOM off the spinner.
      // Get clan member data
      const member = await db
        .prepare(
          'SELECT * FROM clan_members WHERE rsn = ? COLLATE NOCASE OR display_name = ? COLLATE NOCASE',
        )
        .bind(rsn, rsn)
        .first();
      // Per-player WOM calls only for known clan RSNs, so arbitrary strings cost WOM nothing.
      const knownRsn =
        Boolean(member) ||
        Boolean(
          await db
            .prepare('SELECT 1 FROM ironforged_members WHERE nickname = ? COLLATE NOCASE LIMIT 1')
            .bind(rsn)
            .first()
            .catch(() => null),
        );
      const encodedRsn = encodeURIComponent(rsn);
      const womOpts = { agent: 'Profile', ttlMs: PROFILE_WOM_TTL_MS, timeoutMs: 3500, retries: 0 };
      const notQueried = Promise.resolve({ ok: false, status: 0, data: null });
      const womPlayerPromise = knownRsn
        ? womGet(env, `/players/${encodedRsn}`, womOpts)
        : notQueried;
      // period=month is WOM's rolling month; a fixed path keeps the cache key stable.
      const womGainedPromise = knownRsn
        ? womGet(env, `/players/${encodedRsn}/gained?period=month`, womOpts)
        : notQueried;
      // BOTW/SOTW standings for the profile sidebar (fail soft if WOM is slow/down).
      const PROFILE_FINISHED_WITHIN_DAYS = 14;
      const standingsPromise = loadProfileCompetitionStandings(
        env,
        rsn,
        PROFILE_FINISHED_WITHIN_DAYS,
      ).catch(() => ({ ongoing: [], finished: [] }));

      const dbRanks = await db
        .prepare('SELECT * FROM clan_rank_config ORDER BY min_points ASC')
        .all();
      const rankConfig = dbRanks.results || [];

      // Await the WOM calls fired in parallel at the top of the handler.
      const [playerResult, gainedResult, standings] = await Promise.all([
        womPlayerPromise,
        womGainedPromise,
        standingsPromise,
      ]);
      let womData = null;
      let womError = null;
      if (playerResult.ok) {
        womData = playerResult.data;
      } else if (!knownRsn) {
        womError = 'Wise Old Man stats are shown for clan members only';
      } else if (playerResult.status === 404) {
        womError = 'Player not found on Wise Old Man';
      } else {
        womError = 'WOM API temporarily unavailable';
      }
      const competitions = mapProfileBotwSotwCompetitions(standings.ongoing, standings.finished, {
        groupId: WOM_GROUP_ID,
        finishedWithinDays: PROFILE_FINISHED_WITHIN_DAYS,
        limit: 8,
      });

      // Prospects are members on a trial period (tracked via the `prospect` RBAC role in
      // AUTH_DB, not the clan_members.rank field). The profile surfaces this so it can show
      // "Prospect" plus the points-based rank they'll be granted once the period ends.
      //
      // This is always resolved for the *viewed* member (by the URL's rsn), never the logged-in
      // caller. We resolve their Discord id from clan_members first, then fall back to the auth
      // users table by rsn so prospects not yet synced into clan_members still show correctly.
      // Lookups are non-fatal — a failure just omits the badge rather than breaking the profile.
      let prospectDiscordId = member?.discord_id ? String(member.discord_id) : null;
      if (!prospectDiscordId) {
        try {
          const authUser = await env.AUTH_DB.prepare(
            'SELECT discord_id FROM users WHERE rsn = ? COLLATE NOCASE LIMIT 1',
          )
            .bind(rsn)
            .first();
          prospectDiscordId = authUser?.discord_id ? String(authUser.discord_id) : null;
        } catch (e) {
          prospectDiscordId = null;
        }
      }
      let isProspect = false;
      if (prospectDiscordId) {
        try {
          const prospectRow = await env.AUTH_DB.prepare(
            "SELECT 1 AS ok FROM rbac_user_roles WHERE discord_id = ? AND role_id = 'prospect' LIMIT 1",
          )
            .bind(prospectDiscordId)
            .first();
          isProspect = !!prospectRow;
        } catch (e) {
          isProspect = false;
        }
      }

      // Clan points SoT: Iron Forged D1 mirror when present. Otherwise unavailable
      // (no local WOM / clan_point_config scoring).
      let ironforgedMirror = null;
      let pointDetails = emptyClanPointDetails();
      let pointsSource = 'unavailable';
      try {
        const {
          loadIronforgedMirrorForProfile,
          syncIronforgedPointsForMember,
          syncIronforgedIngotsForMember,
          syncIronforgedMemberRecord,
        } = await import('../../lib/ironforgedMirror.js');
        const { mapIronforgedBreakdownToPoints } =
          await import('../../lib/ironforgedBreakdownPoints.js');

        const mirrorIdentity = {
          discordId: prospectDiscordId || member?.discord_id || null,
          rsn,
          force: forceRefresh,
        };

        // Profile refresh button: re-query Iron Forged (roster + score + ingots) before read.
        if (forceRefresh) {
          if (mirrorIdentity.discordId) {
            await syncIronforgedMemberRecord(env, db, mirrorIdentity).catch((err) => {
              console.warn('ironforged member refresh failed:', err?.message || err);
            });
          }
          await syncIronforgedPointsForMember(env, db, mirrorIdentity).catch((err) => {
            console.warn('ironforged points refresh failed:', err?.message || err);
          });
          await syncIronforgedIngotsForMember(env, db, mirrorIdentity).catch((err) => {
            console.warn('ironforged ingots refresh failed:', err?.message || err);
          });
        }

        ironforgedMirror = await loadIronforgedMirrorForProfile(db, {
          discordId: mirrorIdentity.discordId,
          rsn,
        });
        const mirroredTotal =
          ironforgedMirror?.breakdown?.total_points ??
          ironforgedMirror?.score?.total_points ??
          null;
        const mapped = mapIronforgedBreakdownToPoints(ironforgedMirror?.breakdown?.data);
        if (mapped) {
          if (mirroredTotal != null && Number.isFinite(Number(mirroredTotal))) {
            mapped.total = Math.floor(Number(mirroredTotal));
          }
          pointDetails = mapped;
          pointsSource = 'ironforged';
        } else if (mirroredTotal != null && Number.isFinite(Number(mirroredTotal))) {
          pointDetails = {
            ...emptyClanPointDetails(),
            total: Math.floor(Number(mirroredTotal)),
          };
          pointsSource = 'ironforged';
        }
      } catch (mirrorErr) {
        console.warn('ironforged mirror lookup failed:', mirrorErr?.message || mirrorErr);
        pointsSource = 'unavailable';
        pointDetails = emptyClanPointDetails();
      }
      // Calculate rank from the IF points total (0 when mirror is unavailable).
      let rankInfo = null;
      if (rankConfig && rankConfig.length > 0) {
        const sortedRanks = rankConfig.sort((a, b) => a.min_points - b.min_points);
        let currentRank = sortedRanks[0];
        let nextRank = null;

        for (let i = 0; i < sortedRanks.length; i++) {
          if (pointDetails.total >= sortedRanks[i].min_points) {
            currentRank = sortedRanks[i];
            nextRank = sortedRanks[i + 1] || null;
          }
        }

        const currentRankKey = normalizeRankIconKey(
          currentRank.icon || currentRank.rank_name || currentRank.id || 'iron',
        );
        const nextRankKey = nextRank
          ? normalizeRankIconKey(nextRank.icon || nextRank.rank_name || nextRank.id || 'iron')
          : null;

        rankInfo = {
          current: {
            name:
              currentRank.display_name ||
              currentRank.rank_name ||
              currentRank.name ||
              String(currentRank.id || 'Iron'),
            minPoints: currentRank.min_points,
            xpRequired: currentRank.xp_required || 0,
            icon: currentRankKey,
            iconUrl: rankIconUrl(url.origin, currentRank.icon_url, currentRankKey),
          },
          next: nextRank
            ? {
                name:
                  nextRank.display_name ||
                  nextRank.rank_name ||
                  nextRank.name ||
                  String(nextRank.id || 'Iron'),
                minPoints: nextRank.min_points,
                xpRequired: nextRank.xp_required || 0,
                icon: nextRankKey || 'iron',
                iconUrl: rankIconUrl(url.origin, nextRank.icon_url, nextRankKey || 'iron'),
              }
            : null,
          pointsToNext: nextRank ? nextRank.min_points - pointDetails.total : 0,
        };
      }

      // Monthly XP gains (rolling 30 days) from WOM — still useful for activity; not used for points.
      let monthlyXp = 0;
      if (womData && gainedResult.ok) {
        monthlyXp = gainedResult.data?.data?.skills?.overall?.experience?.gained || 0;
      }

      // xpRequired comes from current rank config
      const xpRequired = rankInfo?.current?.xpRequired || 500000;
      const activity = {
        // false when WOM's monthly gain didn't come back (timeout, 429, not on WOM): monthlyXp 0 is then unknown, not real.
        known: Boolean(womData && gainedResult.ok),
        monthlyXp: monthlyXp,
        xpRequired: xpRequired,
        xpProgress: Math.min(100, Math.round((monthlyXp / xpRequired) * 100)),
        meetsRequirement: monthlyXp >= xpRequired,
      };

      if (ironforgedMirror || pointsSource === 'unavailable') {
        const ifTotal =
          ironforgedMirror?.breakdown?.total_points ??
          ironforgedMirror?.score?.total_points ??
          null;
        console.log(
          JSON.stringify({
            dual_run: 'ironforged_score',
            rsn,
            discord_id: prospectDiscordId || member?.discord_id || null,
            points_source: pointsSource,
            points_total: Number(pointDetails?.total) || 0,
            if_total: ifTotal,
            if_rank: ironforgedMirror?.breakdown?.rank ?? ironforgedMirror?.score?.rank ?? null,
            if_score_synced_at: ironforgedMirror?.score?.synced_at ?? null,
            if_breakdown_synced_at: ironforgedMirror?.breakdown?.synced_at ?? null,
            if_ingots: ironforgedMirror?.ingots?.ingots ?? null,
          }),
        );
      }

      return json({
        member: member
          ? {
              discord_id: member.discord_id,
              rsn: member.rsn,
              display_name: member.display_name || member.rsn,
              rank: member.rank,
              join_date: member.join_date,
              is_guest: !member.discord_id,
              is_prospect: isProspect,
            }
          : {
              rsn: rsn,
              display_name: rsn,
              is_prospect: isProspect,
              is_guest: true,
            },
        // WOM enrichment only (not clan-points SoT): combat / activity / competitions.
        wom: womData
          ? {
              id: womData.id,
              username: womData.username,
              displayName: womData.displayName,
              type: womData.type,
              build: womData.build,
              combatLevel: womData.combatLevel,
              latestSnapshot: womData.latestSnapshot,
            }
          : null,
        wom_error: womError,
        enrichment_source: womData ? 'wom' : null,
        points: pointDetails,
        points_source: pointsSource,
        rank: rankInfo,
        activity: activity,
        competitions,
        ironforged_mirror: ironforgedMirror,
      });
    } catch (err) {
      return error(err.message, 500);
    }
  }

  // GET /clan/xp-race/visibility - Auth visibility scope + public display name/model for clan-skills UI.

  return null;
}
