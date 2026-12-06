/**
 * Unit tests for lib/wom.js: the WOM client's cache, in-flight sharing, 404 caching, 429 breaker,
 * stale fallback and User-Agent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetWomForTests, womGet, womStats } from './wom.js';

/** @param {(url: string) => Response} respond */
function stubFetch(respond) {
  const fetchMock = vi.fn(async (url) => respond(String(url)));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const ok = (body) => new Response(JSON.stringify(body), { status: 200 });

beforeEach(() => resetWomForTests());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('womGet', () => {
  it('serves repeat reads from cache within the ttl', async () => {
    const fetchMock = stubFetch(() => ok({ id: 1 }));
    const opts = { agent: 'Test', ttlMs: 60_000 };
    const first = await womGet({}, '/players/a', opts);
    const second = await womGet({}, '/players/a', opts);
    expect(first.data).toEqual({ id: 1 });
    expect(second.source).toBe('memory');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('shares one fetch between identical calls in flight', async () => {
    const fetchMock = stubFetch(() => ok([]));
    const opts = { agent: 'Test', ttlMs: 0 };
    await Promise.all([womGet({}, '/groups/4446', opts), womGet({}, '/groups/4446', opts)]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('caches a 404 so an untracked player is not asked again', async () => {
    const fetchMock = stubFetch(() => new Response('{}', { status: 404 }));
    const opts = { agent: 'Test', ttlMs: 60_000 };
    await womGet({}, '/players/nobody', opts);
    const again = await womGet({}, '/players/nobody', opts);
    expect(again.status).toBe(404);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stops calling WOM for everyone after a 429 and never retries it', async () => {
    const fetchMock = stubFetch(() => new Response('{}', { status: 429 }));
    const opts = { agent: 'Test', ttlMs: 0, retries: 3 };
    const first = await womGet({}, '/players/a', opts);
    const second = await womGet({}, '/players/b', opts);
    expect(first.status).toBe(429);
    expect(second.source).toBe('blocked');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(womStats.blocked).toBe(1);
  });

  it('serves the last good copy while WOM is failing', async () => {
    let fail = false;
    stubFetch(() => (fail ? new Response('{}', { status: 503 }) : ok({ n: 1 })));
    await womGet({}, '/groups/4446', { agent: 'Test', ttlMs: 1 });
    // Step the clock past the ttl explicitly; a real sleep can see no clock movement on a busy runner.
    const later = Date.now() + 1000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    fail = true;
    const res = await womGet({}, '/groups/4446', { agent: 'Test', ttlMs: 1 });
    expect(res.source).toBe('stale');
    expect(res.data).toEqual({ n: 1 });
  });

  it('names the feature in the User-Agent', async () => {
    const fetchMock = stubFetch(() => ok({}));
    await womGet({ WOM_API_KEY: 'k', SITE_DOMAIN: 'ironforged.dev' }, '/players/a', {
      agent: 'Profile',
    });
    const init = fetchMock.mock.calls[0][1];
    expect(init.headers['User-Agent']).toBe('IronForged-Profile/1.0 (ironforged.dev)');
    expect(init.headers['x-api-key']).toBe('k');
  });
});
