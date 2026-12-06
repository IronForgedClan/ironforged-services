/**
 * Tests that the Iron Forged mirror cron doesn't ask again on the next run for a member whose
 * call failed.
 */
import { env } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runIronforgedMirrorCron, upsertIronforgedMemberRow } from '../src/lib/ironforgedMirror.js';
import { createIronforgedMirrorTables } from '../src/db/init.js';

afterEach(() => vi.restoreAllMocks());

describe('ironforged mirror attempts', () => {
  it('stamps a failed member so the next run skips it', async () => {
    const testEnv = {
      ...env,
      IRONFORGED_DEV_API_KEY: 'test-key',
      IRONFORGED_API_BASE: 'https://if.test',
    };
    const db = testEnv.EVENT_TRACK_DB;
    await createIronforgedMirrorTables(db);
    await db.prepare('DELETE FROM ironforged_sync_attempts').run();
    await upsertIronforgedMemberRow(db, {
      id: 'm-stuck',
      discord_id: '200000000000000001',
      nickname: 'Stuck Member',
    });

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('down', { status: 503 }));
    const scoreCalls = () =>
      fetchSpy.mock.calls.filter(([u]) => String(u).includes('/score/Stuck%20Member')).length;

    await runIronforgedMirrorCron(testEnv);
    const afterFirst = scoreCalls();
    expect(afterFirst).toBeGreaterThan(0);

    await runIronforgedMirrorCron(testEnv);
    expect(scoreCalls()).toBe(afterFirst);
  });
});
