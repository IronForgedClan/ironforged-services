/**
 * Worker tests for GET /clan/seasonal-event/delve/icon/:id when the item isn't in the Wiki's /mapping:
 * the Special:Lookup fallback runs only for ids a Delve task uses, so the route can't be used to make
 * us fetch and store arbitrary items.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import { initTestTables } from './helpers.js';
import { setCachedJson } from '../src/lib/d1JsonCache.js';

const db = () => env.EVENT_TRACK_DB;
const icon = (id) =>
  worker.fetch(
    new Request(`https://dev-api.ironforged.dev/clan/seasonal-event/delve/icon/${id}`),
    env,
    createExecutionContext(),
  );

/** Stubs the Wiki: Special:Lookup → the Sled page, and only "Sled_(unwaxed).png" exists. */
function stubWiki() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(typeof input === 'string' ? input : input.url);
    if (url.includes('Special:Lookup'))
      return new Response(null, {
        status: 302,
        headers: { location: 'https://oldschool.runescape.wiki/w/Sled#Unwaxed' },
      });
    if (url.endsWith('Sled_(unwaxed).png'))
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        headers: { 'content-type': 'image/png' },
      });
    return new Response('not found', { status: 404 });
  });
}

describe('Delve icon for an item missing from /mapping', () => {
  beforeAll(async () => {
    await initTestTables(env);
    // A fresh mapping cache that lacks the test ids, so the route never calls /mapping itself.
    await setCachedJson(db(), 'osrs_items.mapping.v1', [
      { id: 1, name: 'Bones', icon: 'Bones.png' },
    ]);
    await db()
      .prepare(
        `INSERT INTO delve_tasks (id, event_id, row_index, title, item_id) VALUES ('t-sled', 'ev', 0, 'Sled', 4083)`,
      )
      .run();
  });
  afterEach(() => vi.restoreAllMocks());

  it('finds, stores and serves the icon when a Delve task uses the id', async () => {
    const spy = stubWiki();
    const res = await icon(4083);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    await res.arrayBuffer();
    // Bodies are read so isolated storage can clean up (it fails on open R2 streams).
    const stored = await env.SUBMISSIONS_BUCKET.get('delve-icons/4083.png');
    expect((await stored.arrayBuffer()).byteLength).toBe(4);

    spy.mockClear();
    const again = await icon(4083);
    expect(again.status).toBe(200);
    await again.arrayBuffer();
    expect(spy).not.toHaveBeenCalled();
  });

  it('answers 404 without calling the Wiki for an id no task uses', async () => {
    const spy = stubWiki();
    const res = await icon(4084);
    expect(res.status).toBe(404);
    await res.text();
    expect(spy).not.toHaveBeenCalled();
  });
});
