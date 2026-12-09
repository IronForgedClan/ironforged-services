/**
 * Unit tests for lib/apiClients.js against a node:sqlite stand-in for D1.
 */
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { initAuthTables } from '../db/init.js';
import {
  API_SCOPES,
  authenticateApiKey,
  createApiClient,
  generateApiKey,
  hashApiKey,
  listApiClients,
  revokeApiClient,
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
beforeEach(async () => {
  db = fakeD1();
  await initAuthTables(db);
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
    await authenticateApiKey(db, `Bearer ${key}`);
    await db.prepare("UPDATE api_clients SET last_used_at = '2000-01-01T00:00:00.000Z'").run();
    const fresh = new Date().toISOString();
    await db.prepare('UPDATE api_clients SET last_used_at = ?').bind(fresh).run();
    await authenticateApiKey(db, `Bearer ${key}`);
    expect((await db.prepare('SELECT last_used_at FROM api_clients').first()).last_used_at).toBe(
      fresh,
    );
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
