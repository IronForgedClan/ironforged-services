/**
 * API clients for the read-only /v1 bot API: key generation, storage in AUTH_DB.api_clients (with
 * expiry and holder; edit and renew) and Bearer-key authentication. Keys are shown once, at
 * creation or renewal; only their SHA-256 is stored.
 */

import { createApiClientsTable } from '../db/init.js';

/** The only scopes a client can hold; each /v1 route requires one. */
export const API_SCOPES = [
  'applicants:read',
  'events:read',
  'attendance:read',
  'seasonal:read',
  'delve:read',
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

const COLUMNS =
  'id, name, scopes, created_by, created_at, last_used_at, revoked_at, expires_at, issued_to, issued_to_name';

/** Lifetimes a key can be issued for, in days; null means it never expires. */
const VALID_DAYS = [30, 90, 365, null];
const DEFAULT_VALID_DAYS = 90;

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
    expires_at: row.expires_at ?? null,
    issued_to: row.issued_to ?? null,
    issued_to_name: row.issued_to_name ?? null,
  };
}

/** @returns {Error} An Error carrying an HTTP status for the route layer. */
function httpError(message, status) {
  return Object.assign(new Error(message), { status });
}

/** @returns {string} The trimmed name; throws 400 when empty or over 80 characters. */
function validName(name) {
  const clean = typeof name === 'string' ? name.trim() : '';
  if (!clean) throw httpError('name is required', 400);
  if (clean.length > 80) throw httpError('name must be at most 80 characters', 400);
  return clean;
}

/** @returns {string[]} The de-duplicated scopes; throws 400 when empty or unknown. */
function validScopes(scopes) {
  if (!Array.isArray(scopes) || !scopes.length || scopes.some((s) => !API_SCOPES.includes(s))) {
    throw httpError(`scopes must be a non-empty subset of ${API_SCOPES.join(', ')}`, 400);
  }
  return [...new Set(scopes)];
}

/** @returns {string|null} ISO expiry for a lifetime in days; throws 400 for an unsupported one. */
function expiryFor(validDays = DEFAULT_VALID_DAYS) {
  if (!VALID_DAYS.includes(validDays))
    throw httpError('validDays must be 30, 90, 365 or null', 400);
  return validDays === null ? null : new Date(Date.now() + validDays * 86_400_000).toISOString();
}

/**
 * The name is the metrics tag, so two live clients must not share it (`exceptId` is the row being
 * edited or renewed). `renewing` words the clash as a leftover renewal rather than a duplicate name.
 */
async function assertNameFree(db, name, exceptId = null, renewing = false) {
  const taken = await db
    .prepare(
      'SELECT expires_at FROM api_clients WHERE name = ? AND revoked_at IS NULL AND id IS NOT ?',
    )
    .bind(name, exceptId)
    .first();
  if (!taken) return;
  if (renewing)
    throw httpError('An earlier renewal of this key is still live. Revoke one of them first.', 409);
  if (taken.expires_at && taken.expires_at <= new Date().toISOString())
    throw httpError(
      'A key with that name has expired but is not revoked. Renew or revoke it first.',
      409,
    );
  throw httpError('A client with that name already exists', 409);
}

/** Inserts a validated client with a fresh key and returns the public shape plus the key. */
async function insertClient(db, { name, scopes, createdBy, expiresAt, issuedTo }) {
  const key = generateApiKey();
  const row = {
    id: crypto.randomUUID(),
    name,
    scopes: JSON.stringify(scopes),
    created_by: createdBy ?? null,
    created_at: new Date().toISOString(),
    expires_at: expiresAt,
    issued_to: issuedTo?.id ?? null,
    issued_to_name: issuedTo?.name ?? null,
  };
  await db
    .prepare(
      'INSERT INTO api_clients (id, name, key_hash, scopes, created_by, created_at, expires_at, issued_to, issued_to_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(
      row.id,
      row.name,
      await hashApiKey(key),
      row.scopes,
      row.created_by,
      row.created_at,
      row.expires_at,
      row.issued_to,
      row.issued_to_name,
    )
    .run();
  return { client: toClient(row), key };
}

/**
 * Creates a client and its key. Throws an Error (status 400) on a bad name, scope list or validDays, 409 on a duplicate live name.
 *
 * @param {D1Database} db - AUTH_DB
 * @param {{ name: string, scopes: string[], createdBy?: string, validDays?: 30|90|365|null, issuedTo?: { id: string, name: string }|null }} input - `validDays` defaults to 90; null never expires.
 * @returns {Promise<{ client: object, key: string }>} `key` is returned only here.
 */
export async function createApiClient(db, { name, scopes, createdBy, validDays, issuedTo }) {
  const cleanName = validName(name);
  const cleanScopes = validScopes(scopes);
  const expiresAt = expiryFor(validDays);
  await ensureTable(db);
  await assertNameFree(db, cleanName);
  return insertClient(db, {
    name: cleanName,
    scopes: cleanScopes,
    createdBy,
    expiresAt,
    issuedTo,
  });
}

/**
 * Edits a live client in place; its key is unchanged. Only fields present in `input` change
 * (`issuedTo: null` clears the holder). Same errors as createApiClient.
 *
 * @param {D1Database} db
 * @param {string} id
 * @param {{ name?: string, scopes?: string[], issuedTo?: { id: string, name: string }|null }} input
 * @returns {Promise<object|null>} The updated client, or null when the id is unknown or revoked.
 */
export async function updateApiClient(db, id, input) {
  const name = 'name' in input ? validName(input.name) : undefined;
  const scopes = 'scopes' in input ? validScopes(input.scopes) : undefined;
  await ensureTable(db);
  const current = await db
    .prepare(`SELECT ${COLUMNS} FROM api_clients WHERE id = ? AND revoked_at IS NULL`)
    .bind(id)
    .first();
  if (!current) return null;
  if (name !== undefined) await assertNameFree(db, name, id);
  const next = {
    name: name ?? current.name,
    scopes: scopes ? JSON.stringify(scopes) : current.scopes,
    issued_to: 'issuedTo' in input ? (input.issuedTo?.id ?? null) : current.issued_to,
    issued_to_name: 'issuedTo' in input ? (input.issuedTo?.name ?? null) : current.issued_to_name,
  };
  await db
    .prepare(
      'UPDATE api_clients SET name = ?, scopes = ?, issued_to = ?, issued_to_name = ? WHERE id = ?',
    )
    .bind(next.name, next.scopes, next.issued_to, next.issued_to_name, id)
    .run();
  return toClient({ ...current, ...next });
}

/**
 * Issues a new key with the same name, scopes and holder as a live client. The source stays
 * live; the caller revokes it once the owner has the new key.
 *
 * @param {D1Database} db
 * @param {string} id - The client being renewed.
 * @param {{ validDays?: 30|90|365|null, createdBy?: string }} input
 * @returns {Promise<{ client: object, key: string, replaces: string }|null>} Null when the source is unknown or revoked.
 */
export async function renewApiClient(db, id, { validDays, createdBy }) {
  const expiresAt = expiryFor(validDays);
  await ensureTable(db);
  const source = await db
    .prepare(`SELECT ${COLUMNS} FROM api_clients WHERE id = ? AND revoked_at IS NULL`)
    .bind(id)
    .first();
  if (!source) return null;
  await assertNameFree(db, source.name, id, true);
  const created = await insertClient(db, {
    name: source.name,
    scopes: JSON.parse(source.scopes),
    createdBy,
    expiresAt,
    issuedTo: source.issued_to ? { id: source.issued_to, name: source.issued_to_name } : null,
  });
  return { ...created, replaces: id };
}

/** @param {D1Database} db @returns {Promise<object[]>} newest first, without key hashes. */
export async function listApiClients(db) {
  await ensureTable(db);
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM api_clients ORDER BY created_at DESC`)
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
      'SELECT id, name, scopes, last_used_at FROM api_clients WHERE key_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)',
    )
    .bind(await hashApiKey(match[1]), new Date().toISOString())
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
