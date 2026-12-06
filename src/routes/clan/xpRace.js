/**
 * The Clan Skills XP race page and its staff controls. "Admiral+" is viewerHasAdmiralPlusAccess.
 * - GET /clan/xp-race/model: public (the custom character .glb)
 * - GET /clan/xp-race/visibility: signed in
 * - GET /clan/xp-race: signed in, plus admiral+ while the race's visibility scope is 'admiral'
 * - POST|DELETE /clan/xp-race/model, GET|PUT /clan/xp-race/config, POST /clan/xp-race/sync-tick: admiral+
 */

import { json, error } from '../../utils/response.js';
import { getAuthUser } from '../../utils/auth.js';
import { viewerHasAdmiralPlusAccess } from '../../lib/staffRank.js';
import { auditUser } from '../../lib/audit.js';
import { createXpRaceTables } from '../../db/init.js';
import {
  getXpRaceResponse,
  normalizeXpRaceDisplayName,
  normalizeXpRaceVisibilityScope,
  readXpRaceConfig,
  runXpRaceSyncStep,
  writeXpRaceConfig,
} from '../../lib/clanXpRace.js';
import {
  deleteXpRaceModel,
  getXpRaceModelObject,
  getXpRaceModelPublicFields,
  putXpRaceModel,
  readXpRaceModelMeta,
  validateXpRaceModelUpload,
  XP_RACE_MODEL_MAX_BYTES,
} from '../../lib/clanXpRaceModel.js';

/** Clan XP race routes. Returns null when no route here matches. */
export async function handleXpRaceRoutes(request, env, url) {
  const { method } = request;
  const db = env.EVENT_TRACK_DB;

  if (method === 'GET' && url.pathname === '/clan/xp-race/visibility') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    await createXpRaceTables(db);
    const config = await readXpRaceConfig(db);
    const model = await getXpRaceModelPublicFields(db);
    return json({
      visibility_scope: config.visibilityScope || 'admiral',
      visibilityScope: config.visibilityScope || 'admiral',
      display_name: config.displayName,
      displayName: config.displayName,
      ...model,
    });
  }

  // GET /clan/xp-race/model - Public custom character GLB (CORS via worker wrapper).
  if (method === 'GET' && url.pathname === '/clan/xp-race/model') {
    await createXpRaceTables(db);
    const meta = await readXpRaceModelMeta(db);
    if (!meta?.updatedAt) return error('No custom model uploaded', 404);
    const obj = await getXpRaceModelObject(env);
    if (!obj) return error('No custom model uploaded', 404);
    const headers = {
      'Content-Type': 'model/gltf-binary',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'public, max-age=300',
    };
    if (obj.size != null) headers['Content-Length'] = String(obj.size);
    return new Response(obj.body, { status: 200, headers });
  }

  // POST /clan/xp-race/model - Upload custom .glb (admiral+).
  if (method === 'POST' && url.pathname === '/clan/xp-race/model') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    if (!(await viewerHasAdmiralPlusAccess(user, env))) return error('Forbidden', 403);

    let form;
    try {
      form = await request.formData();
    } catch {
      return error('Expected multipart form data with a "model" file', 400);
    }
    const file = form.get('model');
    if (!file || typeof file === 'string' || typeof file.arrayBuffer !== 'function') {
      return error('Missing model file (field name: model)', 400);
    }
    const validation = validateXpRaceModelUpload({
      name: file.name,
      type: file.type,
      size: file.size,
    });
    if (!validation.ok) return error(validation.error, 400);

    try {
      await createXpRaceTables(db);
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (bytes.byteLength > XP_RACE_MODEL_MAX_BYTES) {
        return error(
          `Model must be ${Math.floor(XP_RACE_MODEL_MAX_BYTES / (1024 * 1024))}MB or smaller`,
          400,
        );
      }
      const saved = await putXpRaceModel(env, db, {
        bytes,
        contentType: file.type || 'model/gltf-binary',
        updatedBy: String(user.discord_id || ''),
      });
      await auditUser(
        env,
        user,
        'clan_xp_race_model_upload',
        { bytes: saved.bytes, updatedAt: saved.updatedAt },
        request,
      );
      return json({
        ok: true,
        modelUrl: saved.modelUrl,
        modelUpdatedAt: saved.updatedAt,
        modelBytes: saved.bytes,
        hasCustomModel: true,
      });
    } catch (err) {
      return error(err?.message || 'Model upload failed', 500);
    }
  }

  // DELETE /clan/xp-race/model - Remove custom model; UI falls back to bundled default (admiral+).
  if (method === 'DELETE' && url.pathname === '/clan/xp-race/model') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    if (!(await viewerHasAdmiralPlusAccess(user, env))) return error('Forbidden', 403);
    await createXpRaceTables(db);
    const previous = await readXpRaceModelMeta(db);
    await deleteXpRaceModel(env, db);
    await auditUser(
      env,
      user,
      'clan_xp_race_model_delete',
      { previousUpdatedAt: previous?.updatedAt || null },
      request,
    );
    return json({
      ok: true,
      hasCustomModel: false,
      modelUrl: null,
      modelUpdatedAt: null,
      modelBytes: null,
    });
  }

  // GET /clan/xp-race/config - Race start + XP scale + visibility + display name (admiral+).
  if (method === 'GET' && url.pathname === '/clan/xp-race/config') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    if (!(await viewerHasAdmiralPlusAccess(user, env))) return error('Forbidden', 403);
    await createXpRaceTables(db);
    const config = await readXpRaceConfig(db);
    const model = await getXpRaceModelPublicFields(db);
    return json({ ...config, ...model });
  }

  // PUT /clan/xp-race/config - Set race start / scale / visibility / display name (admiral+).
  if (method === 'PUT' && url.pathname === '/clan/xp-race/config') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    if (!(await viewerHasAdmiralPlusAccess(user, env))) return error('Forbidden', 403);

    let body;
    try {
      body = await request.json();
    } catch {
      return error('Invalid JSON body', 400);
    }
    const existing = await readXpRaceConfig(db);
    const startAtRaw = String(body?.startAt || body?.start_at || existing.startAt || '').trim();
    if (!startAtRaw) return error('startAt is required', 400);
    const startMs = Date.parse(startAtRaw);
    if (!Number.isFinite(startMs)) return error('Invalid startAt', 400);
    const startAt = new Date(startMs).toISOString();
    const xpScaleRaw = body?.xpScale ?? body?.xp_scale;
    const visibilityRaw = body?.visibilityScope ?? body?.visibility_scope;
    const displayNameRaw = body?.displayName ?? body?.display_name;
    const saved = await writeXpRaceConfig(db, {
      startAt,
      xpScale: xpScaleRaw != null ? xpScaleRaw : existing.xpScale,
      visibilityScope:
        visibilityRaw != null
          ? normalizeXpRaceVisibilityScope(visibilityRaw)
          : existing.visibilityScope,
      displayName:
        displayNameRaw != null ? normalizeXpRaceDisplayName(displayNameRaw) : existing.displayName,
      updatedBy: String(user.discord_id || ''),
    });
    await auditUser(
      env,
      user,
      'clan_xp_race_config_update',
      {
        startAt: saved.startAt,
        xpScale: saved.xpScale,
        visibilityScope: saved.visibilityScope,
        displayName: saved.displayName,
        resetData: Boolean(saved.resetData),
        previous: {
          startAt: existing.startAt,
          xpScale: existing.xpScale,
          visibilityScope: existing.visibilityScope,
          displayName: existing.displayName,
        },
      },
      request,
    );
    return json({
      startAt: saved.startAt,
      xpScale: saved.xpScale,
      visibilityScope: saved.visibilityScope,
      displayName: saved.displayName,
      resetData: saved.resetData,
      updatedBy: user.discord_id || null,
    });
  }

  // GET /clan/xp-race - Published clan-as-player skills snapshot (read-only; filled by cron).
  if (method === 'GET' && url.pathname === '/clan/xp-race') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    await createXpRaceTables(db);
    const config = await readXpRaceConfig(db);
    const scope = normalizeXpRaceVisibilityScope(config.visibilityScope);
    if (scope === 'admiral' && !(await viewerHasAdmiralPlusAccess(user, env))) {
      return error('Forbidden', 403);
    }
    const payload = await getXpRaceResponse(db, env);
    return json(payload);
  }

  // POST /clan/xp-race/sync-tick - One interactive sync stage (admiral+).
  // Body: { reset?: boolean }. Client loops until done/error; cron uses the same stepper.
  if (method === 'POST' && url.pathname === '/clan/xp-race/sync-tick') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    if (!(await viewerHasAdmiralPlusAccess(user, env))) return error('Forbidden', 403);
    let body = {};
    try {
      body = await request.json();
    } catch {
      body = {};
    }
    const reset = Boolean(body?.reset);
    const summary = await runXpRaceSyncStep(db, env, { reset });
    // Avoid flooding activity_logs on every intermediate tick — only start + terminal.
    if (reset || summary?.done || summary?.error) {
      await auditUser(
        env,
        user,
        reset ? 'clan_xp_race_sync_start' : 'clan_xp_race_sync',
        {
          reset,
          done: Boolean(summary?.done),
          error: summary?.error || null,
          phase: summary?.phase || null,
          phaseLabel: summary?.phaseLabel || null,
          rosterSize: summary?.rosterSize ?? null,
          memberCount: summary?.memberCount ?? null,
        },
        request,
      );
    }
    return json({ ok: !summary.error, ...summary });
  }

  return null;
}
