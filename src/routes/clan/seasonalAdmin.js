/**
 * Seasonal event setup for the site's staff Seasonal pages. "Seasonal staff" is
 * canManageSeasonalIntegration: super admin, manage_osrs, manage_users, view_admin or is_seasonal_team_member.
 * - GET /clan/seasonal-event/visibility: public (edge-cached; the PUT purges it)
 * - GET|PUT /clan/seasonal-event/config, /teams, /submission-target, PUT /visibility: signed in + seasonal staff
 */

import { json, error } from '../../utils/response.js';
import { getAuthUser, getUserPermissions } from '../../utils/auth.js';
import { DELVE_COLS, DELVE_LIMITS, DELVE_ROWS } from '../../lib/delve.js';
import { auditUser } from '../../lib/audit.js';
import {
  getPluginTeamsResponse,
  resolveRosterEventId,
  saveSeasonalTeams,
} from '../../lib/seasonalTeams.js';
import { loadDropInboxConfig, saveDropInboxConfig } from '../../lib/dropInboxConfig.js';
import { seasonalVisibilityCacheKey, canManageSeasonalIntegration } from './shared.js';
import {
  getActiveSeasonalEvent,
  normalizeSeasonalVisibilityScope,
  resolveSeasonalEventEndedByHp,
} from './seasonalEvent.js';
import { mergeEventWithSheetRuntime, fetchSheetEventConfig } from './seasonalSheet.js';
/**
 * Parses the event's repeat-diminishing rules JSON into an array, tolerating malformed input.
 *
 * @param {string} jsonText Raw JSON text (defaults to '[]' when falsy).
 * @returns {any[]} Parsed rules array, or [] on parse failure / non-array.
 */
function parseRepeatDiminishing(jsonText) {
  try {
    const parsed = JSON.parse(jsonText || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Seasonal event config, teams, visibility and submission-target routes. Returns null when no route here matches. */
export async function handleSeasonalAdminRoutes(request, env, url, ctx) {
  const { method } = request;
  const db = env.EVENT_TRACK_DB;

  // =========================================================================
  // SEASONAL EVENT
  // =========================================================================

  // GET /clan/seasonal-event/config - current event config for UI/admin
  if (method === 'GET' && url.pathname === '/clan/seasonal-event/config') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const permissions = await getUserPermissions(user.discord_id, env);
    if (!canManageSeasonalIntegration(env, user, permissions)) {
      return error('Forbidden', 403);
    }

    const event = await getActiveSeasonalEvent(db);
    if (!event) return json({ event: null, teams: [], milestones: [], drop_values: [] });
    const sheetEventConfig = await fetchSheetEventConfig(event).catch(() => null);
    const runtimeEvent = mergeEventWithSheetRuntime(event, sheetEventConfig);

    // Satellite D1 tables (teams/milestones/abilities/etc.) were removed; live config lives on
    // seasonal_events + Google Sheets. Keep empty arrays for older admin clients.
    return json({
      event: runtimeEvent,
      sheet_config: {
        event_id: String(event.id || ''),
        sheet_id: String(event.sheet_id || ''),
        sheet_tab_scoreboard: String(event.sheet_tab_scoreboard || 'scoreboard'),
        sheet_tab_plugin_submissions: String(
          event.sheet_tab_plugin_submissions || 'submissions_plugin',
        ),
        sheet_tab_manual_submissions: String(
          event.sheet_tab_manual_submissions || 'submissions_manual',
        ),
        sheet_tab_event_config: String(event.sheet_tab_event_config || 'event_config'),
        sheet_tab_drop_values: String(event.sheet_tab_drop_values || 'drop_values'),
        sheet_tab_greenlog_requirements: String(
          event.sheet_tab_greenlog_requirements || 'greenlog_requirements',
        ),
        sheet_write_webhook: String(event.sheet_write_webhook || ''),
      },
      sheet_event_config: sheetEventConfig
        ? {
            event_id: sheetEventConfig.event_id,
            event_name: sheetEventConfig.event_name,
            event_start: sheetEventConfig.event_start,
            event_end: sheetEventConfig.event_end,
            event_start_iso: sheetEventConfig.event_start_iso,
            event_end_iso: sheetEventConfig.event_end_iso,
            status: sheetEventConfig.status,
            plugin_keyword: sheetEventConfig.plugin_keyword,
            titan_max_hp: sheetEventConfig.titan_max_hp,
            captains_per_team: sheetEventConfig.captains_per_team,
            daily_damage_cap_per_player: sheetEventConfig.daily_damage_cap_per_player,
            greenlog_default_bonus_damage: sheetEventConfig.greenlog_default_bonus_damage,
            enable_greenlog_bonus: sheetEventConfig.enable_greenlog_bonus,
            repeat_diminishing: Array.isArray(sheetEventConfig.repeat_diminishing)
              ? sheetEventConfig.repeat_diminishing
              : [],
            event_passphrase_configured: !!sheetEventConfig.event_passphrase,
          }
        : null,
      teams: [],
      team_members: [],
      milestones: [],
      drop_values: [],
      repeat_diminishing: parseRepeatDiminishing(runtimeEvent.repeat_diminishing_json),
      captain_abilities: [],
      ingest_keys: [],
      greenlog_requirements: [],
      greenlog_bonus: {
        enabled: Number(runtimeEvent.enable_greenlog_bonus || 0) === 1,
        default_bonus_damage: Number(runtimeEvent.greenlog_default_bonus_damage || 5000),
      },
    });
  }

  // GET /clan/seasonal-event/teams - staff view of the plugin team roster.
  // Same payload the plugin reads from GET /plugins/seasonal/teams, so staff tooling and the
  // plugin can never disagree about what is published.
  if (method === 'GET' && url.pathname === '/clan/seasonal-event/teams') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const permissions = await getUserPermissions(user.discord_id, env);
    if (!canManageSeasonalIntegration(env, user, permissions)) {
      return error('Forbidden', 403);
    }
    const result = await getPluginTeamsResponse(env, url.searchParams.get('event_id'));
    return json(result.body, result.status);
  }

  // PUT /clan/seasonal-event/teams - publish the team roster the plugin syncs (admin).
  // Replaces the whole roster for the event; the plugin treats the response as authoritative
  // and clears slots beyond the returned count, so a partial merge here would strand members.
  if (method === 'PUT' && url.pathname === '/clan/seasonal-event/teams') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const permissions = await getUserPermissions(user.discord_id, env);
    if (!canManageSeasonalIntegration(env, user, permissions)) {
      return error('Forbidden', 403);
    }

    const body = await request.json().catch(() => ({}));
    const { eventId } = await resolveRosterEventId(
      env,
      body?.event_id ?? url.searchParams.get('event_id'),
    );
    if (!eventId) return error('No active seasonal event config found', 404);

    const result = await saveSeasonalTeams(db, eventId, body?.teams);
    if (!result.ok) {
      return json({ error: 'Invalid team roster', details: result.errors }, 400);
    }

    await auditUser(
      env,
      user,
      'seasonal_teams_publish',
      { event_id: eventId, team_count: result.teams.length },
      request,
    );
    return json({ success: true, event_id: eventId, teams: result.teams });
  }

  // GET /clan/seasonal-event/visibility - public visibility scope for seasonal page.
  // Also exposes event_ended (HP hit 0) so the frontend can unlock the Results tab for clan
  // members without needing admiral-gated /state first.
  if (method === 'GET' && url.pathname === '/clan/seasonal-event/visibility') {
    // Every visitor gets this same answer and the app asks for it on first
    // paint, so it sat on the critical path at well over a second of D1 for
    // each of them. The value changes when staff publish or end a season, so
    // a short edge cache costs nothing and takes a seasonal-night crowd down
    // to a handful of origin reads. The PUT below purges it.
    const cache = caches.default;
    const cacheKey = seasonalVisibilityCacheKey();

    const event = await getActiveSeasonalEvent(db);
    const normalizedScope = normalizeSeasonalVisibilityScope(event?.seasonal_visibility_scope);
    const ended = await resolveSeasonalEventEndedByHp(event, db);
    const response = json({
      visibility_scope: normalizedScope,
      event_ended: ended,
      ended,
      event_type: event?.event_type || 'titan',
      // Whether the active event takes website sign-ups; the navbar only offers sign-ups when it does.
      signups: Boolean(event?.signups_open_at),
    });
    response.headers.set('Cache-Control', 'public, max-age=60');
    response.headers.set('X-Cache', ctx ? 'miss' : 'no-ctx');
    if (ctx) {
      // put() rejects some responses outright; surface that instead of
      // silently never caching.
      ctx.waitUntil(
        cache
          .put(cacheKey, response.clone())
          .catch((err) => console.error('visibility cache.put failed', err?.message ?? err)),
      );
    }
    return response;
  }

  // PUT /clan/seasonal-event/visibility - update seasonal visibility scope (admin)
  if (method === 'PUT' && url.pathname === '/clan/seasonal-event/visibility') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const permissions = await getUserPermissions(user.discord_id, env);
    if (!canManageSeasonalIntegration(env, user, permissions)) {
      return error('Forbidden', 403);
    }

    // Staff just changed it; drop the cached copy so the site does not serve
    // a stale scope for up to a minute.
    await caches.default.delete(seasonalVisibilityCacheKey());

    const body = await request.json();
    const visibilityScopeRaw = String(body?.visibility_scope || '')
      .trim()
      .toLowerCase();
    const visibilityScope = visibilityScopeRaw === 'admiral' ? 'admiral' : 'member';
    const event = await getActiveSeasonalEvent(db);
    if (!event?.id) return error('No active seasonal event config found', 404);

    await db
      .prepare(
        `
      UPDATE seasonal_events
      SET seasonal_visibility_scope = ?, updated_at = datetime('now')
      WHERE id = ?
    `,
      )
      .bind(visibilityScope, event.id)
      .run();

    await auditUser(
      env,
      user,
      'seasonal_visibility_update',
      { event_id: event.id, visibility_scope: visibilityScope },
      request,
    );
    return json({ success: true, visibility_scope: visibilityScope });
  }

  // GET /clan/seasonal-event/submission-target - where Submit Drop submissions are routed (admin)
  if (method === 'GET' && url.pathname === '/clan/seasonal-event/submission-target') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const permissions = await getUserPermissions(user.discord_id, env);
    if (!canManageSeasonalIntegration(env, user, permissions)) {
      return error('Forbidden', 403);
    }
    const config = await loadDropInboxConfig(db);
    return json({
      submission_target: config.submission_target,
      discord_webhook_url: config.discord_webhook_url,
      sheet_webhook_url: config.sheet_webhook_url,
      api_url: config.api_url,
      log_webhook_url: config.log_webhook_url,
      passphrase: config.passphrase,
      plugin_keyword: config.plugin_keyword,
      seasonal_event_id: config.seasonal_event_id,
      seasonal_event_passphrase: config.seasonal_event_passphrase,
    });
  }

  // PUT /clan/seasonal-event/submission-target - update the drop submission destination + URLs (admin)
  if (method === 'PUT' && url.pathname === '/clan/seasonal-event/submission-target') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const permissions = await getUserPermissions(user.discord_id, env);
    if (!canManageSeasonalIntegration(env, user, permissions)) {
      return error('Forbidden', 403);
    }

    const body = await request.json().catch(() => ({}));
    const config = await saveDropInboxConfig(db, {
      submission_target: body?.submission_target,
      discord_webhook_url: body?.discord_webhook_url,
      sheet_webhook_url: body?.sheet_webhook_url,
      api_url: body?.api_url,
      log_webhook_url: body?.log_webhook_url,
      passphrase: body?.passphrase,
      plugin_keyword: body?.plugin_keyword,
      seasonal_event_id: body?.seasonal_event_id,
      seasonal_event_passphrase: body?.seasonal_event_passphrase,
    });

    await auditUser(
      env,
      user,
      'seasonal_submission_target_update',
      { submission_target: config.submission_target },
      request,
    );
    return json({
      success: true,
      submission_target: config.submission_target,
      discord_webhook_url: config.discord_webhook_url,
      sheet_webhook_url: config.sheet_webhook_url,
      api_url: config.api_url,
      log_webhook_url: config.log_webhook_url,
      passphrase: config.passphrase,
      plugin_keyword: config.plugin_keyword,
      seasonal_event_id: config.seasonal_event_id,
      seasonal_event_passphrase: config.seasonal_event_passphrase,
    });
  }

  // PUT /clan/seasonal-event/config - upsert event config (admin)
  if (method === 'PUT' && url.pathname === '/clan/seasonal-event/config') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const permissions = await getUserPermissions(user.discord_id, env);
    if (!canManageSeasonalIntegration(env, user, permissions)) {
      return error('Forbidden', 403);
    }

    const body = await request.json();
    const event = body?.event || {};
    // Nested satellite arrays (teams/milestones/abilities/etc.) are ignored — sheet is SoT.
    const greenlogBonus = body?.greenlog_bonus || {};
    const antiAbuse = body?.anti_abuse || {};
    const sheetConfig = body?.sheet_config || {};
    const resolvedEventId = String(sheetConfig.event_id || event.id || '').trim();
    const existingEvent = resolvedEventId
      ? await db.prepare('SELECT * FROM seasonal_events WHERE id = ?').bind(resolvedEventId).first()
      : null;
    const nowIso = new Date().toISOString();
    const defaultEndsAtIso = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const resolvedEventName = String(
      event.name || existingEvent?.name || `Seasonal Event ${resolvedEventId || 'draft'}`,
    ).trim();
    const resolvedEventStartsAt = String(
      event.starts_at || existingEvent?.starts_at || nowIso,
    ).trim();
    const resolvedEventEndsAt = String(
      event.ends_at || existingEvent?.ends_at || defaultEndsAtIso,
    ).trim();

    if (!resolvedEventId) {
      return error('event.id (or sheet_config.event_id) is required');
    }

    const titanMaxHp = Number(event.titan_max_hp || 1000000);
    const repeatDiminishingJson = JSON.stringify(
      Array.isArray(antiAbuse.repeat_diminishing) ? antiAbuse.repeat_diminishing : [],
    );
    const dailyCap =
      antiAbuse.daily_damage_cap_per_player != null
        ? Number(antiAbuse.daily_damage_cap_per_player)
        : null;
    const captainsPerTeam = Number(event.captains_per_team || 0);
    const enableGreenlogBonus =
      greenlogBonus.enabled != null
        ? greenlogBonus.enabled
          ? 1
          : 0
        : event.enable_greenlog_bonus
          ? 1
          : 0;
    const greenlogDefaultBonusDamage = Number(
      greenlogBonus.default_bonus_damage ?? event.greenlog_default_bonus_damage ?? 5000,
    );
    const pluginKeyword =
      String(event.plugin_keyword || 'if_event_list_rl_v1').trim() || 'if_event_list_rl_v1';
    const visibilityScopeRaw = String(
      event.seasonal_visibility_scope || existingEvent?.seasonal_visibility_scope || 'member',
    )
      .trim()
      .toLowerCase();
    const seasonalVisibilityScope = visibilityScopeRaw === 'admiral' ? 'admiral' : 'member';
    const eventType = ['titan', 'delve'].includes(event.event_type)
      ? event.event_type
      : existingEvent?.event_type || 'titan';

    // Delve board size: validated up front so a bad value saves nothing. Changing it clears generated
    // boards (every row pool must then match the new column count) and is refused once the event starts.
    let boardSize = null;
    if (event.board_rows != null || event.board_cols != null) {
      const rows = Number(event.board_rows ?? existingEvent?.board_rows ?? DELVE_ROWS);
      const cols = Number(event.board_cols ?? existingEvent?.board_cols ?? DELVE_COLS);
      const [rMin, rMax] = DELVE_LIMITS.rows;
      const [cMin, cMax] = DELVE_LIMITS.cols;
      if (!Number.isInteger(rows) || rows < rMin || rows > rMax)
        return error(`board_rows must be ${rMin}-${rMax}`, 400);
      if (!Number.isInteger(cols) || cols < cMin || cols > cMax)
        return error(`board_cols must be ${cMin}-${cMax}`, 400);
      const curRows = Number(existingEvent?.board_rows) || DELVE_ROWS;
      const curCols = Number(existingEvent?.board_cols) || DELVE_COLS;
      if (rows !== curRows || cols !== curCols) {
        const startMs = Date.parse(String(existingEvent?.starts_at ?? ''));
        const started = existingEvent && (!Number.isFinite(startMs) || startMs <= Date.now());
        if (started && env.ENVIRONMENT !== 'staging')
          return error('Board size is locked once the event starts', 409);
      }
      boardSize = { rows, cols, changed: rows !== curRows || cols !== curCols };
    }
    // Sign-up window and entry cost: validated up front; omitted fields keep their stored values.
    const signupSets = [];
    for (const k of ['signups_open_at', 'signups_close_at']) {
      if (event[k] === undefined) continue;
      if (event[k] !== null && !Number.isFinite(Date.parse(event[k])))
        return error(`${k} must be an ISO date`, 400);
      signupSets.push([k, event[k]]);
    }
    const signupOpen =
      event.signups_open_at !== undefined ? event.signups_open_at : existingEvent?.signups_open_at;
    const signupClose =
      event.signups_close_at !== undefined
        ? event.signups_close_at
        : existingEvent?.signups_close_at;
    if (signupOpen && signupClose && Date.parse(signupClose) <= Date.parse(signupOpen)) {
      return error('signups_close_at must be after signups_open_at', 400);
    }
    if (event.entry_cost_ingots !== undefined) {
      const c = event.entry_cost_ingots;
      if (c !== null && (!Number.isInteger(c) || c < 0))
        return error('entry_cost_ingots must be a non-negative integer', 400);
      signupSets.push(['entry_cost_ingots', c]);
    }
    const sheetId = String(sheetConfig.sheet_id || event.sheet_id || '').trim() || null;
    const sheetTabScoreboard =
      String(
        sheetConfig.sheet_tab_scoreboard || event.sheet_tab_scoreboard || 'scoreboard',
      ).trim() || 'scoreboard';
    const sheetTabPluginSubmissions =
      String(
        sheetConfig.sheet_tab_plugin_submissions ||
          event.sheet_tab_plugin_submissions ||
          'submissions_plugin',
      ).trim() || 'submissions_plugin';
    const sheetTabManualSubmissions =
      String(
        sheetConfig.sheet_tab_manual_submissions ||
          event.sheet_tab_manual_submissions ||
          'submissions_manual',
      ).trim() || 'submissions_manual';
    const sheetTabEventConfig =
      String(
        sheetConfig.sheet_tab_event_config || event.sheet_tab_event_config || 'event_config',
      ).trim() || 'event_config';
    const sheetTabDropValues =
      String(
        sheetConfig.sheet_tab_drop_values || event.sheet_tab_drop_values || 'drop_values',
      ).trim() || 'drop_values';
    const sheetTabGreenlogRequirements =
      String(
        sheetConfig.sheet_tab_greenlog_requirements ||
          event.sheet_tab_greenlog_requirements ||
          'greenlog_requirements',
      ).trim() || 'greenlog_requirements';
    const sheetWriteWebhook =
      String(sheetConfig.sheet_write_webhook || event.sheet_write_webhook || '').trim() || null;

    await db
      .prepare(
        `
      INSERT INTO seasonal_events (
        id, name, starts_at, ends_at, titan_max_hp, team_a_hp, team_b_hp, team_a_damage, team_b_damage,
        status, daily_damage_cap_per_player, repeat_diminishing_json, captains_per_team, enable_greenlog_bonus, greenlog_default_bonus_damage, plugin_keyword, seasonal_visibility_scope, sheet_id, sheet_tab_scoreboard, sheet_tab_plugin_submissions, sheet_tab_manual_submissions, sheet_tab_event_config, sheet_tab_drop_values, sheet_tab_greenlog_requirements, sheet_write_webhook, event_type, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        starts_at = excluded.starts_at,
        ends_at = excluded.ends_at,
        titan_max_hp = excluded.titan_max_hp,
        status = excluded.status,
        daily_damage_cap_per_player = excluded.daily_damage_cap_per_player,
        repeat_diminishing_json = excluded.repeat_diminishing_json,
        captains_per_team = excluded.captains_per_team,
        enable_greenlog_bonus = excluded.enable_greenlog_bonus,
        greenlog_default_bonus_damage = excluded.greenlog_default_bonus_damage,
        plugin_keyword = excluded.plugin_keyword,
        seasonal_visibility_scope = excluded.seasonal_visibility_scope,
        sheet_id = excluded.sheet_id,
        sheet_tab_scoreboard = excluded.sheet_tab_scoreboard,
        sheet_tab_plugin_submissions = excluded.sheet_tab_plugin_submissions,
        sheet_tab_manual_submissions = excluded.sheet_tab_manual_submissions,
        sheet_tab_event_config = excluded.sheet_tab_event_config,
        sheet_tab_drop_values = excluded.sheet_tab_drop_values,
        sheet_tab_greenlog_requirements = excluded.sheet_tab_greenlog_requirements,
        sheet_write_webhook = excluded.sheet_write_webhook,
        event_type = excluded.event_type,
        updated_at = datetime('now')
    `,
      )
      .bind(
        resolvedEventId,
        resolvedEventName,
        resolvedEventStartsAt,
        resolvedEventEndsAt,
        titanMaxHp,
        titanMaxHp,
        titanMaxHp,
        event.status || 'draft',
        dailyCap,
        repeatDiminishingJson,
        captainsPerTeam,
        enableGreenlogBonus,
        greenlogDefaultBonusDamage,
        pluginKeyword,
        seasonalVisibilityScope,
        sheetId,
        sheetTabScoreboard,
        sheetTabPluginSubmissions,
        sheetTabManualSubmissions,
        sheetTabEventConfig,
        sheetTabDropValues,
        sheetTabGreenlogRequirements,
        sheetWriteWebhook,
        eventType,
      )
      .run();

    if (signupSets.length) {
      await db
        .prepare(
          `UPDATE seasonal_events SET ${signupSets.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`,
        )
        .bind(...signupSets.map(([, v]) => v), resolvedEventId)
        .run();
    }

    if (boardSize) {
      await db
        .prepare('UPDATE seasonal_events SET board_rows = ?, board_cols = ? WHERE id = ?')
        .bind(boardSize.rows, boardSize.cols, resolvedEventId)
        .run();
      if (boardSize.changed)
        await db.prepare('DELETE FROM delve_boards WHERE event_id = ?').bind(resolvedEventId).run();
    }

    // The event save carries who can see it too; drop the edge-cached visibility answer so the site
    // doesn't serve the old scope for up to a minute (same as PUT /visibility).
    await caches.default.delete(seasonalVisibilityCacheKey());

    await auditUser(
      env,
      user,
      'seasonal_config_update',
      { event_id: resolvedEventId, event_name: resolvedEventName },
      request,
    );
    return json({ success: true, event_id: resolvedEventId });
  }

  // GET /clan/seasonal-event/state - public event scoreboard state

  return null;
}
