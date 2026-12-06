/**
 * Worker tests for GET|HEAD /osrs/item-icon: the wiki URL it builds, the status codes the clan
 * feed relies on, and the cache headers. The wiki is stubbed; nothing leaves the test.
 */
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, it, expect, vi } from 'vitest';
import worker from '../src';

/** Calls the Worker as the site's <img> would: API host, no cookie, no auth header. */
async function call(path, method = 'GET') {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://dev-api.ironforged.dev${path}`, { method }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

function stubWiki(response) {
  const stub = vi.fn(async () => response);
  vi.stubGlobal('fetch', stub);
  return stub;
}

afterEach(() => vi.unstubAllGlobals());

describe('GET /osrs/item-icon', () => {
  it('requires a name', async () => {
    const res = await call('/osrs/item-icon');
    expect(res.status).toBe(400);
  });

  it('serves the wiki image with a month-long immutable cache', async () => {
    const stub = stubWiki(new Response('png-bytes', { headers: { 'Content-Type': 'image/png' } }));
    const res = await call('/osrs/item-icon?name=Abyssal%20whip');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=2592000, immutable');
    expect(await res.text()).toBe('png-bytes');
    expect(stub.mock.calls[0][0]).toBe(
      'https://oldschool.runescape.wiki/w/Special:FilePath/Abyssal_whip.png',
    );
    expect(stub.mock.calls[0][1].headers['User-Agent']).toBe('IronForged/site (ironforged.gg)');
  });

  it('answers 404 for a name the wiki does not know', async () => {
    stubWiki(new Response('missing', { status: 404 }));
    const res = await call('/osrs/item-icon?name=Not%20a%20real%20item');
    expect(res.status).toBe(404);
  });

  it('answers 502 when the wiki cannot be reached', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('boom');
      }),
    );
    const res = await call('/osrs/item-icon?name=Dragon%20scimitar');
    expect(res.status).toBe(502);
  });

  it('answers HEAD', async () => {
    stubWiki(new Response('png-bytes', { headers: { 'Content-Type': 'image/png' } }));
    const res = await call('/osrs/item-icon?name=Rune%20platebody', 'HEAD');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
  });
});
