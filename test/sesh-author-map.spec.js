/**
 * Worker tests for GET /sesh-author-map and POST /internal/sesh-hosts/resolve.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { initTestTables } from './helpers.js';

/**
 * @param {object} testEnv
 * @returns {Promise<object>}
 */
async function seshEnv(testEnv = env) {
  const next = { ...testEnv, SERVICE_KEY: 'test-service-key' };
  await initTestTables(next);
  return next;
}

/**
 * @param {object} testEnv
 * @param {string} path
 * @returns {Promise<Response>}
 */
function fetchSeshMap(testEnv, path = '/sesh-author-map') {
  return worker.fetch(
    new Request(`https://api.example.com${path}`, {
      headers: { 'X-Service-Key': testEnv.SERVICE_KEY },
    }),
    testEnv,
    createExecutionContext(),
  );
}

describe('GET /sesh-author-map', () => {
  it('rejects a missing service key', async () => {
    const testEnv = await seshEnv();
    const res = await worker.fetch(
      new Request('https://api.example.com/sesh-author-map'),
      testEnv,
      createExecutionContext(),
    );
    expect(res.status).toBe(403);
  });

  it('writes clan RSN instead of Discord display name or raw id', async () => {
    const testEnv = await seshEnv();
    await testEnv.AUTH_DB.prepare(
      `INSERT INTO users (discord_id, username, global_name, rsn, created_at, updated_at)
       VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))`,
    )
      .bind('111', 'discuser', 'Discord Nick', null)
      .run();
    await testEnv.EVENT_TRACK_DB.prepare(
      `INSERT INTO clan_members (discord_id, rsn, display_name) VALUES (?, ?, ?)`,
    )
      .bind('111', 'ClanRsn', 'ClanRsn')
      .run();

    const res = await fetchSeshMap(testEnv);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.authors['111']).toBe('ClanRsn');
    expect(body.count).toBe(1);
  });
});

describe('POST /internal/sesh-hosts/resolve', () => {
  it('resolves Discord IDs against the Iron Forged member cache', async () => {
    const testEnv = await seshEnv();
    await testEnv.EVENT_TRACK_DB.prepare(
      `INSERT INTO ironforged_members (
         id, discord_id, nickname, rsn_key, is_booster, is_prospect,
         is_blacklisted, is_banned, synced_at
       ) VALUES (?, ?, ?, ?, 0, 0, 0, 0, datetime('now'))`,
    )
      .bind('if-1', '402576224800473098', 'Sycamonia', 'sycamonia')
      .run();

    const res = await worker.fetch(
      new Request('https://api.example.com/internal/sesh-hosts/resolve', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Service-Key': testEnv.SERVICE_KEY,
        },
        body: JSON.stringify({
          discord_ids: ['402576224800473098', '999'],
        }),
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.hosts['402576224800473098']).toBe('Sycamonia');
    expect(body.unresolved).toEqual(['999']);
  });
});
