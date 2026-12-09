/**
 * Unit tests for lib/apiClients.js against a node:sqlite stand-in for D1.
 */
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  API_SCOPES,
  authenticateApiKey,
  createApiClient,
  generateApiKey,
  hashApiKey,
  listApiClients,
  renewApiClient,
  revokeApiClient,
  updateApiClient,
} from './apiClients.js';

/** Minimal D1 shape (prepare/bind/run/first/all/batch) over an in-memory SQLite. */
function fakeD1() {
  const sqlite = new DatabaseSync(':memory:');
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
  });
  return {
    prepare: (sql) => stmt(sql),
    batch: async (stmts) => Promise.all(stmts.map((s) => s.run())),
  };
}

let db;
// No initAuthTables: the table must be created on first use, since it only runs at login.
beforeEach(() => {
  db = fakeD1();
});

describe('keys', () => {
  it('generates ifk_ keys of the documented shape', () => {
    expect(generateApiKey()).toMatch(/^ifk_[A-Za-z0-9_-]{43}$/);
    expect(generateApiKey()).not.toBe(generateApiKey());
  });

  it('hashes to stable 64-char hex', async () => {
    const a = await hashApiKey('ifk_x');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashApiKey('ifk_x')).toBe(a);
    expect(await hashApiKey('ifk_y')).not.toBe(a);
  });
});

describe('createApiClient', () => {
  it('rejects names over 80 characters with status 400', async () => {
    await expect(
      createApiClient(db, { name: 'x'.repeat(81), scopes: ['events:read'] }),
    ).rejects.toMatchObject({ status: 400 });
    await createApiClient(db, { name: 'x'.repeat(80), scopes: ['events:read'] });
  });

  it('rejects a duplicate name among live clients with 409, but not after revoking', async () => {
    const { client } = await createApiClient(db, { name: 'bot', scopes: ['events:read'] });
    await expect(
      createApiClient(db, { name: ' bot ', scopes: ['events:read'] }),
    ).rejects.toMatchObject({ status: 409 });
    await revokeApiClient(db, client.id);
    await createApiClient(db, { name: 'bot', scopes: ['events:read'] });
  });

  it('says so when the clashing name belongs to an expired, unrevoked key', async () => {
    await createApiClient(db, { name: 'bot', scopes: scopesOf });
    await db
      .prepare('UPDATE api_clients SET expires_at = ?')
      .bind('2000-01-01T00:00:00.000Z')
      .run();
    await expect(createApiClient(db, { name: 'bot', scopes: scopesOf })).rejects.toMatchObject({
      status: 409,
      message: 'A key with that name has expired but is not revoked. Renew or revoke it first.',
    });
  });

  it('returns the key once and stores only its hash', async () => {
    const { client, key } = await createApiClient(db, {
      name: 'bot',
      scopes: ['events:read'],
      createdBy: '1',
    });
    expect(key).toMatch(/^ifk_/);
    expect(client).toMatchObject({ name: 'bot', scopes: ['events:read'] });
    const row = await db.prepare('SELECT key_hash FROM api_clients').first();
    expect(row.key_hash).toBe(await hashApiKey(key));
    expect(JSON.stringify(await listApiClients(db))).not.toContain(row.key_hash);
  });

  it('rejects unknown scopes, empty scopes and empty names', async () => {
    await expect(createApiClient(db, { name: 'x', scopes: ['nope'] })).rejects.toThrow(/scope/);
    await expect(createApiClient(db, { name: 'x', scopes: [] })).rejects.toThrow(/scope/);
    await expect(createApiClient(db, { name: '  ', scopes: [API_SCOPES[0]] })).rejects.toThrow(
      /name/,
    );
  });

  it('knows exactly seven scopes', () => expect(API_SCOPES).toHaveLength(7));
});

describe('authenticateApiKey', () => {
  it('accepts a valid key and records last_used_at', async () => {
    const { client, key } = await createApiClient(db, { name: 'bot', scopes: ['events:read'] });
    const res = await authenticateApiKey(db, `Bearer ${key}`);
    expect(res.client).toEqual({ id: client.id, name: 'bot', scopes: ['events:read'] });
    const row = await db.prepare('SELECT last_used_at FROM api_clients').first();
    expect(row.last_used_at).toBeTruthy();
  });

  it('throttles last_used_at writes to once a minute', async () => {
    const { key } = await createApiClient(db, { name: 'bot', scopes: ['events:read'] });
    const lastUsed = async () =>
      (await db.prepare('SELECT last_used_at FROM api_clients').first()).last_used_at;
    const old = '2000-01-01T00:00:00.000Z';
    await db.prepare('UPDATE api_clients SET last_used_at = ?').bind(old).run();
    await authenticateApiKey(db, `Bearer ${key}`);
    const stamped = await lastUsed();
    expect(stamped).not.toBe(old);
    await authenticateApiKey(db, `Bearer ${key}`);
    expect(await lastUsed()).toBe(stamped);
  });

  it.each([
    ['missing header', null],
    ['wrong scheme', 'Basic abc'],
    ['lowercase scheme', 'bearer ifk_abc'],
    ['unknown key', 'Bearer ifk_unknown'],
    ['empty token', 'Bearer '],
  ])('rejects %s', async (_n, header) => {
    expect(await authenticateApiKey(db, header)).toEqual({ error: 'unauthorized' });
  });

  it('rejects trailing whitespace and revoked keys', async () => {
    const { client, key } = await createApiClient(db, { name: 'bot', scopes: ['events:read'] });
    expect(await authenticateApiKey(db, `Bearer ${key} x`)).toEqual({ error: 'unauthorized' });
    expect(await revokeApiClient(db, client.id)).toBe(true);
    expect(await authenticateApiKey(db, `Bearer ${key}`)).toEqual({ error: 'unauthorized' });
    expect(await revokeApiClient(db, client.id)).toBe(false);
  });
});

const DAY_MS = 86_400_000;
const scopesOf = ['events:read'];

describe('expiry and holder', () => {
  it('defaults a new key to 90 days', async () => {
    const { client } = await createApiClient(db, { name: 'bot', scopes: scopesOf });
    expect(Math.abs(Date.parse(client.expires_at) - (Date.now() + 90 * DAY_MS))).toBeLessThan(
      60_000,
    );
  });

  it('stores no expiry when validDays is null', async () => {
    const { client } = await createApiClient(db, {
      name: 'bot',
      scopes: scopesOf,
      validDays: null,
    });
    expect(client.expires_at).toBeNull();
  });

  it('rejects validDays 7 with status 400', async () => {
    await expect(
      createApiClient(db, { name: 'bot', scopes: scopesOf, validDays: 7 }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('stores the holder', async () => {
    await createApiClient(db, {
      name: 'bot',
      scopes: scopesOf,
      issuedTo: { id: '42', name: 'Karl' },
    });
    expect(await listApiClients(db)).toMatchObject([{ issued_to: '42', issued_to_name: 'Karl' }]);
  });

  it('refuses a key one second past expires_at', async () => {
    const { key } = await createApiClient(db, { name: 'bot', scopes: scopesOf });
    await db
      .prepare('UPDATE api_clients SET expires_at = ?')
      .bind(new Date(Date.now() - 1000).toISOString())
      .run();
    expect(await authenticateApiKey(db, `Bearer ${key}`)).toEqual({ error: 'unauthorized' });
  });

  it('upgrades an old table', async () => {
    await db
      .prepare(
        'CREATE TABLE api_clients (id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, created_by TEXT, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT)',
      )
      .run();
    await db
      .prepare(
        "INSERT INTO api_clients (id, name, key_hash, scopes, created_at) VALUES ('1', 'old', 'h', '[\"events:read\"]', '2026-01-01T00:00:00.000Z')",
      )
      .run();
    expect(await listApiClients(db)).toMatchObject([
      { name: 'old', expires_at: null, issued_to: null, issued_to_name: null },
    ]);
  });
});

describe('updateApiClient', () => {
  it('changes scopes without changing the key', async () => {
    const { client, key } = await createApiClient(db, { name: 'bot', scopes: scopesOf });
    const updated = await updateApiClient(db, client.id, { scopes: ['metrics:read'] });
    expect(updated.scopes).toEqual(['metrics:read']);
    expect((await authenticateApiKey(db, `Bearer ${key}`)).client.scopes).toEqual(['metrics:read']);
  });

  it('keeps its own name but 409s on another live name', async () => {
    const { client } = await createApiClient(db, { name: 'bot', scopes: scopesOf });
    await createApiClient(db, { name: 'other', scopes: scopesOf });
    expect((await updateApiClient(db, client.id, { name: 'bot' })).name).toBe('bot');
    await expect(updateApiClient(db, client.id, { name: 'other' })).rejects.toMatchObject({
      status: 409,
    });
  });

  it('rejects empty and unknown scopes with 400', async () => {
    const { client } = await createApiClient(db, { name: 'bot', scopes: scopesOf });
    await expect(updateApiClient(db, client.id, { scopes: [] })).rejects.toMatchObject({
      status: 400,
    });
    await expect(updateApiClient(db, client.id, { scopes: ['nope'] })).rejects.toMatchObject({
      status: 400,
    });
  });

  it('changes only the holder when only issuedTo is given, and null clears it', async () => {
    const { client } = await createApiClient(db, { name: 'bot', scopes: scopesOf });
    const held = await updateApiClient(db, client.id, { issuedTo: { id: '42', name: 'Karl' } });
    expect(held).toMatchObject({ name: 'bot', scopes: scopesOf, issued_to: '42' });
    const cleared = await updateApiClient(db, client.id, { issuedTo: null });
    expect(cleared).toMatchObject({ issued_to: null, issued_to_name: null });
  });

  it('returns null for a revoked id', async () => {
    const { client } = await createApiClient(db, { name: 'bot', scopes: scopesOf });
    await revokeApiClient(db, client.id);
    expect(await updateApiClient(db, client.id, { name: 'x' })).toBeNull();
  });
});

describe('renewApiClient', () => {
  it('copies name, scopes and holder, returns a new key and leaves the source live', async () => {
    const issuedTo = { id: '42', name: 'Karl' };
    const { client, key } = await createApiClient(db, { name: 'bot', scopes: scopesOf, issuedTo });
    const renewed = await renewApiClient(db, client.id, { validDays: 30, createdBy: '7' });
    expect(renewed.replaces).toBe(client.id);
    expect(renewed.client).toMatchObject({
      name: 'bot',
      scopes: scopesOf,
      issued_to: '42',
      issued_to_name: 'Karl',
      created_by: '7',
    });
    expect(renewed.client.id).not.toBe(client.id);
    expect(renewed.key).not.toBe(key);
    expect((await authenticateApiKey(db, `Bearer ${key}`)).client.id).toBe(client.id);
    expect((await authenticateApiKey(db, `Bearer ${renewed.key}`)).client.id).toBe(
      renewed.client.id,
    );
  });

  it('rejects validDays 7 with 400', async () => {
    const { client } = await createApiClient(db, { name: 'bot', scopes: scopesOf });
    await expect(renewApiClient(db, client.id, { validDays: 7 })).rejects.toMatchObject({
      status: 400,
    });
  });

  it('defaults to 90 days', async () => {
    const { client } = await createApiClient(db, { name: 'bot', scopes: scopesOf });
    const { client: renewed } = await renewApiClient(db, client.id, {});
    const days = (Date.parse(renewed.expires_at) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(89.9);
    expect(days).toBeLessThanOrEqual(90);
  });

  it('409s with a renewal-specific message when an earlier renewal is still live', async () => {
    const { client } = await createApiClient(db, { name: 'bot', scopes: scopesOf });
    const { client: copy } = await renewApiClient(db, client.id, {});
    const message = 'An earlier renewal of this key is still live. Revoke one of them first.';
    for (const id of [client.id, copy.id]) {
      await expect(renewApiClient(db, id, {})).rejects.toMatchObject({ status: 409, message });
    }
  });

  it('returns null for a revoked source', async () => {
    const { client } = await createApiClient(db, { name: 'bot', scopes: scopesOf });
    await revokeApiClient(db, client.id);
    expect(await renewApiClient(db, client.id, { validDays: 90 })).toBeNull();
  });
});
