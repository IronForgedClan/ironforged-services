/**
 * API clients for the read-only /v1 bot API: key generation, storage in AUTH_DB.api_clients and
 * Bearer-key authentication. Keys are shown once at creation; only their SHA-256 is stored.
 */

import { createApiClientsTable } from '../db/init.js';

/** The only scopes a client can hold; each /v1 route requires one. */
export const API_SCOPES = [
  'applicants:read',
  'events:read',
  'attendance:read',
  'seasonal:read',
  'activity:read',
  'competitions:read',
  'metrics:read',
];

/** last_used_at is rewritten at most this often per client, to keep D1 writes down. */
const LAST_USED_WRITE_MS = 60_000;

/** Per-binding "table exists" promises; a failed attempt is dropped so the next call retries. */
const tableReady = new WeakMap();

/** @param {D1Database} db */
function ensureTable(db) {
  if (!tableReady.has(db)) {
    tableReady.set(
      db,
      createApiClientsTable(db).catch((err) => {
        tableReady.delete(db);
        throw err;
      }),
    );
  }
  return tableReady.get(db);
}

/** @param {Uint8Array} bytes @returns {string} base64url without padding */
function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** @returns {string} `ifk_` + 32 random bytes as base64url (43 chars). */
export function generateApiKey() {
  return `ifk_${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

/**
 * @param {string} key
 * @returns {Promise<string>} SHA-256 as 64-char lowercase hex.
 */
export async function hashApiKey(key) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Public shape of a row: never the hash. */
function toClient(row) {
  return {
    id: row.id,
    name: row.name,
    scopes: JSON.parse(row.scopes),
    created_by: row.created_by ?? null,
    created_at: row.created_at,
    last_used_at: row.last_used_at ?? null,
    revoked_at: row.revoked_at ?? null,
  };
}

/**
 * Creates a client and its key. Throws an Error (status 400) on a bad name or scope list, 409 on a duplicate live name.
 *
 * @param {D1Database} db - AUTH_DB
 * @param {{ name: string, scopes: string[], createdBy?: string }} input
 * @returns {Promise<{ client: object, key: string }>} `key` is returned only here.
 */
export async function createApiClient(db, { name, scopes, createdBy }) {
  const cleanName = typeof name === 'string' ? name.trim() : '';
  if (!cleanName) throw Object.assign(new Error('name is required'), { status: 400 });
  if (cleanName.length > 80) {
    throw Object.assign(new Error('name must be at most 80 characters'), { status: 400 });
  }
  if (!Array.isArray(scopes) || !scopes.length || scopes.some((s) => !API_SCOPES.includes(s))) {
    throw Object.assign(
      new Error(`scopes must be a non-empty subset of ${API_SCOPES.join(', ')}`),
      {
        status: 400,
      },
    );
  }
  await ensureTable(db);
  // The name is the metrics tag, so two live clients must not share it.
  const taken = await db
    .prepare('SELECT 1 AS n FROM api_clients WHERE name = ? AND revoked_at IS NULL')
    .bind(cleanName)
    .first();
  if (taken)
    throw Object.assign(new Error('A client with that name already exists'), { status: 409 });
  const key = generateApiKey();
  const id = crypto.randomUUID();
  const uniqueScopes = [...new Set(scopes)];
  const createdAt = new Date().toISOString();
  await db
    .prepare(
      'INSERT INTO api_clients (id, name, key_hash, scopes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .bind(
      id,
      cleanName,
      await hashApiKey(key),
      JSON.stringify(uniqueScopes),
      createdBy ?? null,
      createdAt,
    )
    .run();
  return {
    client: toClient({
      id,
      name: cleanName,
      scopes: JSON.stringify(uniqueScopes),
      created_by: createdBy,
      created_at: createdAt,
    }),
    key,
  };
}

/** @param {D1Database} db @returns {Promise<object[]>} newest first, without key hashes. */
export async function listApiClients(db) {
  await ensureTable(db);
  const { results } = await db
    .prepare(
      'SELECT id, name, scopes, created_by, created_at, last_used_at, revoked_at FROM api_clients ORDER BY created_at DESC',
    )
    .all();
  return results.map(toClient);
}

/** @returns {Promise<boolean>} False when the id is unknown or already revoked. */
export async function revokeApiClient(db, id) {
  await ensureTable(db);
  const res = await db
    .prepare('UPDATE api_clients SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
    .bind(new Date().toISOString(), id)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

/**
 * Resolves an `Authorization: Bearer ifk_...` header to its client.
 *
 * @param {D1Database} db
 * @param {string|null|undefined} authorizationHeader
 * @returns {Promise<{ client: { id: string, name: string, scopes: string[] } } | { error: 'unauthorized' }>}
 */
export async function authenticateApiKey(db, authorizationHeader) {
  const match = /^Bearer (ifk_[A-Za-z0-9_-]+)$/.exec(authorizationHeader ?? '');
  if (!match) return { error: 'unauthorized' };
  await ensureTable(db);
  const row = await db
    .prepare(
      'SELECT id, name, scopes, last_used_at FROM api_clients WHERE key_hash = ? AND revoked_at IS NULL',
    )
    .bind(await hashApiKey(match[1]))
    .first();
  if (!row) return { error: 'unauthorized' };
  const last = row.last_used_at ? Date.parse(row.last_used_at) : 0;
  if (Date.now() - last >= LAST_USED_WRITE_MS) {
    // Best effort: a failed stamp must not fail an otherwise valid request.
    await db
      .prepare('UPDATE api_clients SET last_used_at = ? WHERE id = ?')
      .bind(new Date().toISOString(), row.id)
      .run()
      .catch(() => {});
  }
  return { client: { id: row.id, name: row.name, scopes: JSON.parse(row.scopes) } };
}
