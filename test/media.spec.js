/**
 * Worker tests for GET /media/<key> and for drop images stored and served as R2 keys.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';
import { submitSeasonalDrop } from '../src/lib/seasonalDropSubmit.js';

let testEnv;
const call = (path, opts) =>
  worker.fetch(apiRequest(path, opts), testEnv, createExecutionContext());

beforeAll(async () => {
  testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
  await initTestTables(testEnv);
  await env.SUBMISSIONS_BUCKET.put('seasonal-drops/7/a.png', new Uint8Array([1, 2, 3]), {
    httpMetadata: { contentType: 'image/png' },
  });
  await env.SUBMISSIONS_BUCKET.put('rank-icons/iron.png', new Uint8Array([9]), {
    httpMetadata: { contentType: 'image/png' },
  });
  await env.SUBMISSIONS_BUCKET.put('private/x', new Uint8Array([5]));
});

describe('GET /media/<key>', () => {
  it('streams an allowed key with immutable caching, no login', async () => {
    const res = await call('/media/seasonal-drops/7/a.png');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([1, 2, 3]);
  });

  it('404s on other prefixes, traversal and missing objects', async () => {
    for (const p of [
      '/media/private/x',
      '/media/../x',
      '/media/seasonal-drops/%2e%2e/private/x',
      '/media/seasonal-drops/..%2fprivate/x',
      '/media/seasonal-drops%5c..%5cx',
      '/media//seasonal-drops/7/a.png',
      '/media/seasonal-drops/7/missing.png',
    ]) {
      expect((await call(p)).status, p).toBe(404);
    }
  });
});

describe('drop images by key', () => {
  it('stores the key (no https://) and the listing returns imageUrl on the request host', async () => {
    const shot = new File([new Uint8Array(8)], 'drop.png', { type: 'image/png' });
    const result = await submitSeasonalDrop(testEnv, testEnv.EVENT_TRACK_DB, {
      activeEvent: { id: 7 },
      boss: 'Callisto',
      item: 'Ring',
      notes: '',
      screenshot: shot,
      submitterRsn: 'Faal Kun',
      submittedBy: 'x',
    });
    expect(result.ok).toBe(true);
    const row = await testEnv.EVENT_TRACK_DB.prepare(
      'SELECT screenshot_url FROM drop_inbox WHERE id = ?',
    )
      .bind(result.body.submission_id)
      .first();
    expect(row.screenshot_url).toMatch(/^seasonal-drops\/7\/.+drop\.png$/);
    expect(row.screenshot_url).not.toContain('https://');

    const { token } = await seedAuthUser(testEnv, {
      discordId: 'media-1',
      permissions: ['is_events_team_member'],
    });
    const listed = await (await call('/clan/drop-inbox', { token })).json();
    const item = listed.items.find((i) => i.id === result.body.submission_id);
    expect(item.imageUrl).toBe(`https://api.example.com/media/${row.screenshot_url}`);
  });

  it('turns a legacy full URL row into the same key-based imageUrl', async () => {
    await testEnv.EVENT_TRACK_DB.prepare(
      `INSERT INTO drop_inbox (id, rsn, boss, item, screenshot_url, source, reviewed_status, created_at)
       VALUES ('legacy-1', 'A', 'B', 'C', 'https://imgs.old.example/seasonal-drops/7/a.png', 'plugin', 'pending', '2026-08-15T16:00:00.000Z')`,
    ).run();
    const { token } = await seedAuthUser(testEnv, {
      discordId: 'media-2',
      permissions: ['is_events_team_member'],
    });
    const listed = await (await call('/clan/drop-inbox', { token })).json();
    expect(listed.items.find((i) => i.id === 'legacy-1').imageUrl).toBe(
      'https://api.example.com/media/seasonal-drops/7/a.png',
    );
  });
});
