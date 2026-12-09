/**
 * Worker test: /v1 is reachable through the real entry point on an API host and answers in the
 * error envelope. Gate details are unit-tested in src/lib/v1.test.js.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { createApiClient } from '../src/lib/apiClients.js';
import { initTestTables } from './helpers.js';

const get = (path, key) =>
  worker.fetch(
    new Request(`https://api.ironforged.dev${path}`, {
      headers: key ? { Authorization: `Bearer ${key}` } : {},
    }),
    env,
    createExecutionContext(),
  );

describe('/v1 gate', () => {
  it('401s without a key, 404s unknown paths with one, 405s writes', async () => {
    await initTestTables(env);
    const { key } = await createApiClient(env.AUTH_DB, { name: 'gate', scopes: ['events:read'] });
    const noKey = await get('/v1/events');
    expect(noKey.status).toBe(401);
    expect((await noKey.json()).error.code).toBe('unauthorized');
    const nope = await get('/v1/nope', key);
    expect(nope.status).toBe(404);
    expect((await nope.json()).error.code).toBe('not_found');
    const post = await worker.fetch(
      new Request('https://api.ironforged.dev/v1/events', { method: 'POST' }),
      env,
      createExecutionContext(),
    );
    expect(post.status).toBe(405);
  });
});
