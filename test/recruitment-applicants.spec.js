/**
 * Worker tests for GET /admin/recruitment/applicants: access by role and the public CSV export fetch.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import { resetApplicantsCache } from '../src/lib/applicantsSheet.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';

let testEnv;
const call = (token, e = testEnv) =>
  worker.fetch(apiRequest('/admin/recruitment/applicants', { token }), e, createExecutionContext());

beforeAll(async () => {
  testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
  await initTestTables(testEnv);
});
afterEach(() => {
  vi.restoreAllMocks();
  resetApplicantsCache();
});

describe('GET /admin/recruitment/applicants', () => {
  it('401 when signed out', async () => {
    expect((await call(undefined)).status).toBe(401);
  });

  it('403 for a member without access', async () => {
    const { token } = await seedAuthUser(testEnv, { discordId: 'applicants-member' });
    expect((await call(token)).status).toBe(403);
  });

  it('503 for the recruitment role when the sheet is not configured', async () => {
    const { token } = await seedAuthUser(testEnv, {
      discordId: 'applicants-recruiter-unset',
      roleNames: ['recruitment_team'],
    });
    const res = await call(token, { ...testEnv, APPLICANTS_SHEET_ID: '' });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'applicants sheet not configured' });
  });

  const recruiter = (id) =>
    seedAuthUser(testEnv, { discordId: id, roleNames: ['recruitment_team'] });
  const e = () => ({ ...testEnv, APPLICANTS_SHEET_ID: 'sheet123' });
  const EXPORT_URL = 'https://docs.google.com/spreadsheets/d/sheet123/export?format=csv';

  it('200 with parsed rows from the public CSV export, no credentials sent', async () => {
    const { token } = await recruiter('applicants-recruiter');
    const calls = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      calls.push({
        url: String(input?.url ?? input),
        method: init?.method,
        headers: init?.headers,
      });
      return new Response('Applicant,Notes\n,filler\nBob,"hi, there"\n', {
        headers: { 'content-type': 'text/csv; charset=utf-8' },
      });
    });
    const body = await (await call(token, e())).json();
    expect(body).toMatchObject({ count: 1, cached: false });
    expect(body.applicants[0]).toMatchObject({ row: 3, applicant: 'Bob', notes: 'hi, there' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(EXPORT_URL);
    expect(calls[0].method).toBe('GET');
    expect(new Headers(calls[0].headers).has('authorization')).toBe(false);
    expect((await (await call(token, e())).json()).cached).toBe(true);
  });

  it('502 when Google answers with the HTML sign-in page (sheet not public)', async () => {
    const { token } = await recruiter('applicants-recruiter-html');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<html>Sign in</html>', { headers: { 'content-type': 'text/html' } }),
    );
    const res = await call(token, e());
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'applicants sheet unavailable' });
  });

  it('502 on a non-2xx response', async () => {
    const { token } = await recruiter('applicants-recruiter-404');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('nope', { status: 404 }));
    expect((await call(token, e())).status).toBe(502);
  });
});
