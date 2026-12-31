/**
 * Worker tests for the AI submission check: skips, success, refusal, bad JSON, 429 and the super-admin re-check route.
 * The Anthropic client is a stub; no real API calls.
 */
import Anthropic from '@anthropic-ai/sdk';
import { createExecutionContext, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { saveDropInboxConfig } from '../src/lib/dropInboxConfig.js';
import { checkSubmission, scheduleSubmissionCheck } from '../src/lib/submissionCheck.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';

const KEY = 'seasonal-drops/test/shot.png';

async function seedRow(testEnv, id, extra = {}) {
  await initTestTables(testEnv);
  await testEnv.SUBMISSIONS_BUCKET.put(KEY, new Uint8Array([137, 80, 78, 71]), {
    httpMetadata: { contentType: extra.type || 'image/png' },
  });
  await testEnv.EVENT_TRACK_DB.prepare(
    `INSERT INTO drop_inbox (id, rsn, boss, item, screenshot_url, source, reviewed_status, created_at, ai_checked_at)
     VALUES (?, 'Faal Kun', 'Callisto', 'Tyrannical ring', ?, 'plugin', 'pending', '2026-08-15T16:00:00.000Z', ?)`,
  )
    .bind(id, extra.noShot ? null : KEY, extra.checkedAt ?? null)
    .run();
}

const reply = (obj, stop = 'end_turn') => ({
  stop_reason: stop,
  model: 'claude-opus-5-5',
  content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) }],
});
const stub = (impl) => {
  const calls = [];
  return {
    calls,
    beta: { messages: { create: async (args) => (calls.push(args), impl(args)) } },
  };
};
const ok = {
  verdict: 'likely_valid',
  reason: 'Ring drop shown.',
  seen: 'Tyrannical ring, Faal Kun',
  keyword_seen: false,
  item: 'Tyrannical ring',
  shot_time: '',
};
const rowOf = (e, id) =>
  e.EVENT_TRACK_DB.prepare('SELECT * FROM drop_inbox WHERE id = ?').bind(id).first();
const keyed = { ...env, ANTHROPIC_API_KEY: 'test-key' };

describe('checkSubmission', () => {
  it('skips without a key and makes no call', async () => {
    await seedRow(env, 's-nokey');
    const client = stub(() => reply(ok));
    expect(await checkSubmission({ ...env, ANTHROPIC_API_KEY: '' }, 's-nokey', { client })).toEqual(
      {
        checked: false,
        skipped: 'no_key',
      },
    );
    expect(client.calls).toHaveLength(0);
  });

  it('skips a row with no screenshot or one already checked', async () => {
    await seedRow(keyed, 's-noshot', { noShot: true });
    await seedRow(keyed, 's-done', { checkedAt: '2026-08-16T00:00:00.000Z' });
    const client = stub(() => reply(ok));
    expect((await checkSubmission(keyed, 's-noshot', { client })).skipped).toBe('no_screenshot');
    expect((await checkSubmission(keyed, 's-done', { client })).skipped).toBe('already_checked');
    expect(client.calls).toHaveLength(0);
  });

  it('writes the verdict and sends the facts and image', async () => {
    await seedRow(keyed, 's-ok');
    const client = stub(() => reply(ok));
    await checkSubmission(keyed, 's-ok', { client });
    const row = await rowOf(keyed, 's-ok');
    expect(row).toMatchObject({
      ai_verdict: 'likely_valid',
      ai_reason: ok.reason,
      ai_seen: ok.seen,
      ai_item: 'Tyrannical ring',
      ai_error: null,
    });
    expect(row.ai_checked_at).toBeTruthy();
    const call = client.calls[0];
    expect(call.model).toBe('claude-opus-5-5');
    expect(call.thinking).toBeUndefined();
    expect(call.messages[0].content[0].source.media_type).toBe('image/png');
    expect(call.messages[0].content[1].text).toContain('Item: Tyrannical ring');
  });

  it('never stores the event passphrase as the item', async () => {
    await seedRow(keyed, 's-pass');
    await saveDropInboxConfig(keyed.EVENT_TRACK_DB, { passphrase: 'Santa Party Hat' });
    await checkSubmission(keyed, 's-pass', {
      client: stub(() => reply({ ...ok, item: 'santa party hat' })),
    });
    await saveDropInboxConfig(keyed.EVENT_TRACK_DB, { passphrase: '' });
    expect(await rowOf(keyed, 's-pass')).toMatchObject({
      ai_item: null,
      ai_verdict: 'likely_valid',
      ai_error: null,
    });
  });

  it('re-checks an already-checked row with force', async () => {
    await seedRow(keyed, 's-force', { checkedAt: '2026-08-16T00:00:00.000Z' });
    const client = stub(() => reply(ok));
    await checkSubmission(keyed, 's-force', { force: true, client });
    expect(client.calls).toHaveLength(1);
    expect((await rowOf(keyed, 's-force')).ai_verdict).toBe('likely_valid');
  });

  it('records a refusal, bad JSON and a schema miss as errors', async () => {
    for (const [id, r, code] of [
      ['s-ref', reply('', 'refusal'), 'refusal'],
      ['s-json', reply('not json'), 'invalid_json'],
      ['s-enum', reply({ ...ok, verdict: 'maybe' }), 'invalid_result'],
    ]) {
      await seedRow(keyed, id);
      await checkSubmission(keyed, id, { client: stub(() => r) });
      const row = await rowOf(keyed, id);
      expect(row.ai_error).toBe(code);
      expect(row.ai_verdict).toBeNull();
    }
  });

  it('keeps a long answer, cut to fit, instead of failing the check', async () => {
    await seedRow(keyed, 's-long');
    const long = { ...ok, reason: 'r'.repeat(900), seen: 's'.repeat(700) };
    await checkSubmission(keyed, 's-long', { client: stub(() => reply(long)) });
    const row = await rowOf(keyed, 's-long');
    expect(row.ai_error).toBeNull();
    expect(row.ai_verdict).toBe('likely_valid');
    expect(row.ai_reason.length).toBeLessThanOrEqual(300);
    expect(row.ai_seen.length).toBeLessThanOrEqual(200);
  });

  it('records a 429 once with no extra calls of ours', async () => {
    await seedRow(keyed, 's-429');
    const client = stub(() => {
      throw new Anthropic.RateLimitError(429, {}, 'slow down', new Headers());
    });
    await checkSubmission(keyed, 's-429', { client });
    expect(client.calls).toHaveLength(1);
    expect((await rowOf(keyed, 's-429')).ai_error).toBe('rate_limited');
  });

  it('refuses an unsupported image type without calling', async () => {
    await seedRow(keyed, 's-bmp', { type: 'image/bmp' });
    const client = stub(() => reply(ok));
    await checkSubmission(keyed, 's-bmp', { client });
    expect(client.calls).toHaveLength(0);
    expect((await rowOf(keyed, 's-bmp')).ai_error).toBe('unsupported_image_type');
  });

  it('scheduleSubmissionCheck never throws, even when the check does', async () => {
    const waited = [];
    const broken = { ANTHROPIC_API_KEY: 'k', EVENT_TRACK_DB: {} };
    expect(() =>
      scheduleSubmissionCheck(broken, { waitUntil: (p) => waited.push(p) }, 'x'),
    ).not.toThrow();
    await expect(waited[0]).resolves.toBeUndefined();
  });
});

describe('POST /clan/drop-inbox/:id/ai-check', () => {
  it('is super-admin only and 404s an unknown drop', async () => {
    const testEnv = { ...keyed, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
    await seedRow(testEnv, 'r-1');
    const events = await seedAuthUser(testEnv, {
      discordId: 'ev-9',
      permissions: ['is_events_team_member'],
    });
    const denied = await worker.fetch(
      apiRequest('/clan/drop-inbox/r-1/ai-check', { method: 'POST', token: events.token }),
      testEnv,
      createExecutionContext(),
    );
    expect(denied.status).toBe(403);
    const sa = await seedAuthUser(testEnv, { discordId: 'sa-9', superAdmin: true });
    const missing = await worker.fetch(
      apiRequest('/clan/drop-inbox/nope/ai-check', { method: 'POST', token: sa.token }),
      sa.env,
      createExecutionContext(),
    );
    expect(missing.status).toBe(404);
  });
});
