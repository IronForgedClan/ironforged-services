/**
 * Worker tests for the API root and host routing: the public plugin API host versus the website
 * gateway, and which CORS each answers with.
 */
import { env, createExecutionContext, waitOnExecutionContext, SELF } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import worker from '../src';

describe('API worker', () => {
  it('responds with API metadata (unit style)', async () => {
    const request = new Request('http://example.com');
    // Create an empty context to pass to `worker.fetch()`.
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    // Wait for all `Promise`s passed to `ctx.waitUntil()` to settle before running test assertions
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.name).toBe('Iron Forged Services');
    expect(payload.endpoints?.auth).toBe('/auth/*');
  });

  it('responds with API metadata (integration style)', async () => {
    const response = await SELF.fetch('http://example.com');
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(payload.endpoints?.clan).toBe('/clan/*');
  });
});

describe('Iron Forged public API host', () => {
  it('serves the public catalog without website routes', async () => {
    const request = new Request('https://api.ironforged.dev/');
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(200);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(response.headers.get('Access-Control-Allow-Credentials')).toBeNull();
    const payload = await response.json();
    expect(payload.name).toBe('Iron Forged API');
    expect(payload.endpoints?.plugins).toBe('GET /plugins');
    expect(payload.endpoints?.events).toBe('GET /plugins/events');
    expect(payload.endpoints?.auth).toBeUndefined();
    expect(payload.endpoints?.admin).toBeUndefined();
    expect(payload.endpoints?.clan).toBeUndefined();
  });

  it('routes website paths through the gateway with credentialed site CORS', async () => {
    const request = new Request('https://api.ironforged.dev/admin/users', {
      headers: { Origin: 'https://ironforged.dev' },
    });
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(401);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://ironforged.dev');
    expect(response.headers.get('Access-Control-Allow-Credentials')).toBe('true');
  });

  it('does not hand /auth to the public handler on the API host', async () => {
    const request = new Request('https://api.ironforged.dev/auth/callback');
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(400); // gateway auth route: missing authorization code
  });

  it('serves plugin feeds on the website gateway host', async () => {
    const request = new Request('https://dev-api.ironforged.dev/plugins/seasonal');
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.ok).toBe(true);
    expect(payload).toHaveProperty('catalog');
  });

  it('lists plugin feeds', async () => {
    const request = new Request('https://api.ironforged.dev/plugins');
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.name).toBe('Iron Forged Plugins API');
    expect(payload.endpoints?.events?.path).toBe('GET /plugins/events');
    expect(payload.endpoints?.seasonal_drops?.path).toBe('POST /plugins/seasonal/drops');
  });

  it('returns a seasonal snapshot without website routes', async () => {
    const request = new Request('https://api.ironforged.dev/plugins/seasonal');
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.ok).toBe(true);
    expect(payload).toHaveProperty('event');
    expect(payload).toHaveProperty('catalog');
  });

  it('rejects unauthenticated seasonal drop submits', async () => {
    const form = new FormData();
    form.append('rsn', 'TestRsn');
    form.append('boss', 'Callisto');
    form.append('item', 'Tyrannical ring');
    form.append('screenshot', new Blob(['x'], { type: 'image/png' }), 'drop.png');
    const request = new Request('https://api.ironforged.dev/plugins/seasonal/drops', {
      method: 'POST',
      body: form,
    });
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect([401, 404, 503]).toContain(response.status);
    const payload = await response.json();
    expect(payload.error).toBeTruthy();
  });
});
