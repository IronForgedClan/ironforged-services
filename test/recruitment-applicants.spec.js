/**
 * Worker tests for GET /admin/recruitment/applicants: access by role and the read-only sheet fetch.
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

  it('200 with parsed rows for the recruitment role, read-only with a stubbed Google', async () => {
    const { token } = await seedAuthUser(testEnv, {
      discordId: 'applicants-recruiter',
      roleNames: ['recruitment_team'],
    });
    const { privateKey } = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    );
    const der = new Uint8Array(await crypto.subtle.exportKey('pkcs8', privateKey));
    const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`;
    const calls = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input?.url ?? input);
      calls.push([url, init?.method || 'GET']);
      if (url.includes('oauth2.googleapis.com')) return Response.json({ access_token: 'tok' });
      return Response.json({
        values: [
          ['Applicant', 'Notes'],
          ['', 'filler'],
          ['Bob', 'hi'],
        ],
      });
    });
    const e = {
      ...testEnv,
      APPLICANTS_SHEET_ID: 'sheet123',
      GOOGLE_SERVICE_ACCOUNT_EMAIL: 'sa@example.iam.gserviceaccount.com',
      GOOGLE_PRIVATE_KEY: pem,
    };
    const body = await (await call(token, e)).json();
    expect(body).toMatchObject({ count: 1, cached: false });
    expect(body.applicants[0]).toMatchObject({ row: 3, applicant: 'Bob', notes: 'hi' });
    expect(calls.at(-1)).toEqual([
      'https://sheets.googleapis.com/v4/spreadsheets/sheet123/values/A:Z',
      'GET',
    ]);
    expect((await (await call(token, e)).json()).cached).toBe(true);
  });
});
