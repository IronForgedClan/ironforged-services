/**
 * Tests that staff "Update" on seasonal sign-ups moves applicants to the front of the ingot refresh,
 * even if their figure is under an hour old, and adds no calls of its own.
 */
import { env } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  prioritizeIngotSync,
  runIronforgedMirrorCron,
  upsertIronforgedMemberRow,
} from '../src/lib/ironforgedMirror.js';
import { createIronforgedMirrorTables } from '../src/db/init.js';

afterEach(() => vi.restoreAllMocks());

describe('ingot sync priority', () => {
  it('refreshes prioritised members on the next run even when fresh, then clears the priority', async () => {
    const testEnv = {
      ...env,
      IRONFORGED_DEV_API_KEY: 'test-key',
      IRONFORGED_API_BASE: 'https://if.test',
    };
    const db = testEnv.EVENT_TRACK_DB;
    await createIronforgedMirrorTables(db);
    for (const t of ['ironforged_sync_attempts', 'ironforged_ingots', 'ironforged_ingot_priority'])
      await db.prepare(`DELETE FROM ${t}`).run();
    const now = new Date().toISOString();
    for (const [id, did, nick] of [
      ['m-pri', '200000000000000011', 'Pri Member'],
      ['m-fresh', '200000000000000012', 'Fresh Member'],
    ]) {
      await upsertIronforgedMemberRow(db, { id, discord_id: did, nickname: nick });
      await db
        .prepare(
          'INSERT INTO ironforged_ingots (member_id, discord_id, nickname, ingots, synced_at) VALUES (?, ?, ?, 1, ?)',
        )
        .bind(id, did, nick, now)
        .run();
    }
    expect(await prioritizeIngotSync(db, ['m-pri'])).toBe(1);

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (u) =>
        String(u).includes('/ingots')
          ? new Response(JSON.stringify({ ingots: 777 }), { status: 200 })
          : new Response('down', { status: 503 }),
      );
    const ingotCalls = (did) =>
      fetchSpy.mock.calls.filter(([u]) => String(u).includes(`/members/${did}/ingots`)).length;

    await runIronforgedMirrorCron(testEnv);
    expect(ingotCalls('200000000000000011')).toBe(1);
    expect(ingotCalls('200000000000000012')).toBe(0);
    expect(
      (await db.prepare("SELECT ingots FROM ironforged_ingots WHERE member_id = 'm-pri'").first())
        .ingots,
    ).toBe(777);
    expect(
      (await db.prepare('SELECT COUNT(*) AS n FROM ironforged_ingot_priority').first()).n,
    ).toBe(0);

    await runIronforgedMirrorCron(testEnv);
    expect(ingotCalls('200000000000000011')).toBe(1);
  });
});
