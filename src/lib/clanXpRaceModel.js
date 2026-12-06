/**
 * Clan-skills character model storage (R2 + clan_app_config meta).
 * Default UI model remains the Pages static asset; custom uploads override it.
 */

import { resolveSubmissionsBucket } from './adminR2.js';

/** Fixed R2 object key for the active custom character model. */
export const XP_RACE_MODEL_R2_KEY = 'clan-skills/character-model.glb';
/** Meta blob in clan_app_config. */
export const XP_RACE_MODEL_META_KEY = 'clan_xp_race::model';
/** Soft upload ceiling (bytes). */
export const XP_RACE_MODEL_MAX_BYTES = 20 * 1024 * 1024;

/**
 * @param {string|null|undefined} updatedAt
 * @returns {string|null} API-relative path with cache buster, or null when no custom model.
 */
export function buildXpRaceModelPublicPath(updatedAt) {
  if (!updatedAt) return null;
  return `/clan/xp-race/model?v=${encodeURIComponent(String(updatedAt))}`;
}

/**
 * @param {D1Database} db
 * @returns {Promise<{ updatedAt: string, bytes: number, contentType: string, updatedBy: string|null }|null>}
 */
export async function readXpRaceModelMeta(db) {
  try {
    const row = await db
      .prepare('SELECT value FROM clan_app_config WHERE key = ?')
      .bind(XP_RACE_MODEL_META_KEY)
      .first();
    if (!row?.value) return null;
    const parsed = JSON.parse(row.value);
    const updatedAt = parsed?.updatedAt ? String(parsed.updatedAt) : null;
    if (!updatedAt) return null;
    return {
      updatedAt,
      bytes: Number(parsed.bytes) || 0,
      contentType: String(parsed.contentType || 'model/gltf-binary'),
      updatedBy: parsed.updatedBy ? String(parsed.updatedBy) : null,
    };
  } catch {
    return null;
  }
}

/**
 * @param {D1Database} db
 * @param {{ updatedAt: string, bytes: number, contentType: string, updatedBy?: string|null }} meta
 */
async function writeXpRaceModelMeta(db, meta) {
  await db
    .prepare(
      'INSERT OR REPLACE INTO clan_app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
    )
    .bind(XP_RACE_MODEL_META_KEY, JSON.stringify(meta))
    .run();
}

/**
 * @param {D1Database} db
 */
async function clearXpRaceModelMeta(db) {
  await db
    .prepare('DELETE FROM clan_app_config WHERE key = ?')
    .bind(XP_RACE_MODEL_META_KEY)
    .run();
}

/**
 * Validates an uploaded GLB before writing to R2.
 *
 * @param {{ name?: string, type?: string, size?: number }} file
 * @returns {{ ok: true } | { ok: false, error: string }}
 */
export function validateXpRaceModelUpload(file) {
  const name = String(file?.name || '').toLowerCase();
  const type = String(file?.type || '').toLowerCase();
  const size = Number(file?.size) || 0;
  if (!size) return { ok: false, error: 'Empty file' };
  if (size > XP_RACE_MODEL_MAX_BYTES) {
    return {
      ok: false,
      error: `Model must be ${Math.floor(XP_RACE_MODEL_MAX_BYTES / (1024 * 1024))}MB or smaller`,
    };
  }
  const looksGlb =
    name.endsWith('.glb') ||
    type === 'model/gltf-binary' ||
    type === 'application/octet-stream' ||
    type === '';
  if (!looksGlb) return { ok: false, error: 'Only .glb models are supported' };
  return { ok: true };
}

/**
 * Stores a custom character model and updates meta.
 *
 * @param {object} env
 * @param {D1Database} db
 * @param {{ bytes: ArrayBuffer|Uint8Array, contentType?: string, updatedBy?: string|null }} input
 * @returns {Promise<{ modelUrl: string, updatedAt: string, bytes: number }>}
 */
export async function putXpRaceModel(env, db, input) {
  const resolved = resolveSubmissionsBucket(env);
  if (!resolved?.bucket) throw new Error('R2 submissions bucket is not configured');

  const bytes =
    input.bytes instanceof Uint8Array ? input.bytes : new Uint8Array(input.bytes);
  // Always the GLB type: a client-chosen type (text/html) would render on the API origin.
  const contentType = 'model/gltf-binary';
  const updatedAt = new Date().toISOString();

  await resolved.bucket.put(XP_RACE_MODEL_R2_KEY, bytes, {
    httpMetadata: { contentType },
    customMetadata: {
      updatedAt,
      updatedBy: String(input.updatedBy || ''),
    },
  });

  await writeXpRaceModelMeta(db, {
    updatedAt,
    bytes: bytes.byteLength,
    contentType,
    updatedBy: input.updatedBy || null,
  });

  return {
    modelUrl: buildXpRaceModelPublicPath(updatedAt),
    updatedAt,
    bytes: bytes.byteLength,
  };
}

/**
 * Removes the custom model (UI falls back to the bundled default).
 *
 * @param {object} env
 * @param {D1Database} db
 */
export async function deleteXpRaceModel(env, db) {
  const resolved = resolveSubmissionsBucket(env);
  if (resolved?.bucket) {
    try {
      await resolved.bucket.delete(XP_RACE_MODEL_R2_KEY);
    } catch {
      /* best-effort */
    }
  }
  await clearXpRaceModelMeta(db);
}

/**
 * @param {object} env
 * @returns {Promise<R2ObjectBody|null>}
 */
export async function getXpRaceModelObject(env) {
  const resolved = resolveSubmissionsBucket(env);
  if (!resolved?.bucket) return null;
  return resolved.bucket.get(XP_RACE_MODEL_R2_KEY);
}

/**
 * Public model fields for visibility / race payloads.
 *
 * @param {D1Database} db
 * @returns {Promise<{ hasCustomModel: boolean, modelUrl: string|null, modelUpdatedAt: string|null, modelBytes: number|null }>}
 */
export async function getXpRaceModelPublicFields(db) {
  const meta = await readXpRaceModelMeta(db);
  if (!meta?.updatedAt) {
    return {
      hasCustomModel: false,
      modelUrl: null,
      modelUpdatedAt: null,
      modelBytes: null,
    };
  }
  return {
    hasCustomModel: true,
    modelUrl: buildXpRaceModelPublicPath(meta.updatedAt),
    modelUpdatedAt: meta.updatedAt,
    modelBytes: meta.bytes || null,
  };
}
