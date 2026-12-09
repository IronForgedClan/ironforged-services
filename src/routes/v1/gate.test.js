/** Failed-auth flood: once an IP is over its limit, the gate answers 429 without touching D1. */
import { describe, expect, it, vi } from 'vitest';
import { handleV1Routes } from './index.js';

const call = (env, key, ip) => {
  const request = new Request('https://api.example.com/v1/events', {
    headers: { 'CF-Connecting-IP': ip, Authorization: `Bearer ${key}` },
  });
  return handleV1Routes(request, env, new URL(request.url), { waitUntil: () => {} });
};

describe('v1 failed-auth limiter', () => {
  it('429s a flooding IP with zero D1 prepares', async () => {
    const stmt = { bind: () => stmt, first: async () => null, run: async () => ({}) };
    const prepare = vi.fn(() => stmt);
    const env = { AUTH_DB: { prepare } };
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 8, 12, 0, 30));
    for (let i = 0; i < 120; i++) {
      expect((await call(env, `ifk_bogus${i}`, '198.51.100.1')).status).toBe(401);
    }
    prepare.mockClear();
    const res = await call(env, 'ifk_bogus', '198.51.100.1');
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('30');
    expect(prepare).not.toHaveBeenCalled();
    // A different IP still reaches auth.
    expect((await call(env, 'ifk_bogus', '198.51.100.2')).status).toBe(401);
    expect(prepare).toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
