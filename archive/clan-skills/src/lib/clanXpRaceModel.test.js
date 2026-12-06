/**
 * Unit tests for lib/clanXpRaceModel.js: the cache-busted model path and the .glb upload checks.
 */
import { describe, expect, it } from 'vitest';
import {
  buildXpRaceModelPublicPath,
  validateXpRaceModelUpload,
  XP_RACE_MODEL_MAX_BYTES,
} from './clanXpRaceModel.js';

describe('clanXpRaceModel helpers', () => {
  it('builds a cache-busted public path', () => {
    expect(buildXpRaceModelPublicPath(null)).toBeNull();
    expect(buildXpRaceModelPublicPath('2026-01-01T00:00:00.000Z')).toBe(
      '/clan/xp-race/model?v=2026-01-01T00%3A00%3A00.000Z',
    );
  });

  it('accepts .glb uploads under the size cap', () => {
    expect(
      validateXpRaceModelUpload({
        name: 'hero.glb',
        type: 'model/gltf-binary',
        size: 1024,
      }),
    ).toEqual({ ok: true });
  });

  it('rejects oversized or non-glb files', () => {
    expect(
      validateXpRaceModelUpload({
        name: 'hero.glb',
        type: 'model/gltf-binary',
        size: XP_RACE_MODEL_MAX_BYTES + 1,
      }).ok,
    ).toBe(false);
    expect(
      validateXpRaceModelUpload({
        name: 'hero.gltf',
        type: 'model/gltf+json',
        size: 1024,
      }).ok,
    ).toBe(false);
  });
});
