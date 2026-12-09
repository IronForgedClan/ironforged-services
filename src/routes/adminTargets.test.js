/**
 * Tests for the /admin/api-clients target allow-list: a Worker only reaches its own key store,
 * plus staging from prod when STAGING_AUTH_DB is bound.
 */
import { describe, expect, it } from 'vitest';
import { apiClientTargets, keysDb } from './admin.js';

const AUTH_DB = { name: 'own' };
const STAGING_AUTH_DB = { name: 'staging' };

describe('apiClientTargets and keysDb', () => {
  it('staging Worker: only staging, rejects prod and never falls back to AUTH_DB', () => {
    const env = { ENVIRONMENT: 'staging', AUTH_DB, STAGING_AUTH_DB };
    expect(apiClientTargets(env)).toEqual(['staging']);
    expect(keysDb(env, 'prod')).toBeNull();
    expect(keysDb(env, 'staging')).toBe(AUTH_DB);
  });

  it('prod Worker with the binding: prod is AUTH_DB, staging is STAGING_AUTH_DB', () => {
    const env = { ENVIRONMENT: 'production', AUTH_DB, STAGING_AUTH_DB };
    expect(apiClientTargets(env)).toEqual(['prod', 'staging']);
    expect(keysDb(env, 'prod')).toBe(AUTH_DB);
    expect(keysDb(env, 'staging')).toBe(STAGING_AUTH_DB);
  });

  it('prod Worker without the binding: only prod, rejects staging', () => {
    const env = { ENVIRONMENT: 'production', AUTH_DB };
    expect(apiClientTargets(env)).toEqual(['prod']);
    expect(keysDb(env, 'staging')).toBeNull();
  });
});
