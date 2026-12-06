/**
 * Worker tests for the CRONS_ENABLED and MAINTENANCE flags.
 */
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi } from 'vitest';
import worker from '../src';

// Spy on the job runner so "true" proves jobs are scheduled without running them.
const ran = [];
vi.mock('../src/lib/audit.js', async (orig) => ({
  ...(await orig()),
  runAuditedCron: (_env, name) => {
    ran.push(name);
    return Promise.resolve();
  },
}));

const base = { ...env, SITE_DOMAIN: 'ironforged.dev' };

async function call(request, e) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(request, e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

describe('CRONS_ENABLED', () => {
  const run = async (e) => {
    const pending = [];
    await worker.scheduled({}, e, { waitUntil: (p) => pending.push(p) });
    await Promise.allSettled(pending);
    return pending.length;
  };
  it('schedules no job when unset or not "true"', async () => {
    expect(await run({ ...base, CRONS_ENABLED: undefined })).toBe(0);
    expect(await run({ ...base, CRONS_ENABLED: '1' })).toBe(0);
    expect(ran).toEqual([]);
  });
  it('schedules jobs when "true"', async () => {
    await run({ ...base, CRONS_ENABLED: 'true' });
    expect(ran).toContain('ironforged_mirror');
  });
});

describe('MAINTENANCE', () => {
  const on = { ...base, MAINTENANCE: 'true' };
  const body = { error: 'maintenance', message: 'Moving servers, back shortly.' };

  it('503s a gateway POST with site CORS', async () => {
    const res = await call(
      new Request('https://api.ironforged.dev/clan/seasonal/signup', {
        method: 'POST',
        headers: { Origin: 'https://ironforged.dev' },
      }),
      on,
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual(body);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://ironforged.dev');
    expect(res.headers.get('Access-Control-Allow-Credentials')).toBe('true');
  });

  it('503s the public plugin drop POST with public CORS', async () => {
    const res = await call(
      new Request('https://api.ironforged.dev/plugins/seasonal/drops', { method: 'POST' }),
      on,
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual(body);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  it('lets GET and OPTIONS through', async () => {
    const get = await call(new Request('https://api.ironforged.dev/health'), on);
    expect(get.status).toBe(200);
    const opt = await call(
      new Request('https://api.ironforged.dev/clan/seasonal/signup', {
        method: 'OPTIONS',
        headers: { Origin: 'https://ironforged.dev' },
      }),
      on,
    );
    expect(opt.status).toBe(204);
  });

  it('does not block POSTs when off', async () => {
    const res = await call(
      new Request('https://api.ironforged.dev/clan/seasonal/signup', { method: 'POST' }),
      base,
    );
    expect(res.status).not.toBe(503);
  });
});
