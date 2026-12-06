/**
 * Unit tests for lib/forgeHeatSync.js: the cron waits out its interval after a failed attempt
 * instead of calling WOM again.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runForgeHeatCron } from './forgeHeatSync.js';

/** Minimal D1 stand-in: remembers forge_heat_state, answers every other query empty. */
function fakeDb() {
  let attemptedAt = null;
  return {
    prepare(sql) {
      let args = [];
      const stmt = {
        bind: (...a) => ((args = a), stmt),
        first: async () =>
          /FROM forge_heat_state/.test(sql) && attemptedAt ? { attempted_at: attemptedAt } : null,
        run: async () => {
          if (/INSERT INTO forge_heat_state/.test(sql)) attemptedAt = args[0];
          return {};
        },
        all: async () => ({ results: [] }),
      };
      return stmt;
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('runForgeHeatCron', () => {
  it('does not call WOM again within the interval after a failed attempt', async () => {
    const fetchSpy = vi.fn(async () => new Response('down', { status: 503 }));
    vi.stubGlobal('fetch', fetchSpy);
    const env = { EVENT_TRACK_DB: fakeDb() };

    expect(await runForgeHeatCron(env)).toMatchObject({ skipped: 'wom failed' });
    const callsAfterFirst = fetchSpy.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);

    expect(await runForgeHeatCron(env)).toEqual({ skipped: 'attempted within six hours' });
    expect(fetchSpy.mock.calls.length).toBe(callsAfterFirst);
  });
});
