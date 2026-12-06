/**
 * Unit tests for lib/seasonalDropSubmit.js: passphrase compare, catalog matching, plugin data and
 * screenshot checks, and submitSeasonalDrop writing to the drop inbox first.
 */
import { describe, expect, it } from 'vitest';
import {
  catalogAllowsDrop,
  parsePluginData,
  sanitizeScreenshotName,
  submitSeasonalDrop,
  timingSafeEqualString,
  validateScreenshot,
} from './seasonalDropSubmit.js';

/**
 * @returns {{ statements: { sql: string, args: unknown[] }[], prepare: Function }}
 */
function mockInboxDb() {
  const statements = [];
  return {
    statements,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async run() {
              statements.push({ sql, args });
              return { success: true };
            },
          };
        },
        async run() {
          statements.push({ sql, args: [] });
          return { success: true };
        },
      };
    },
  };
}

describe('timingSafeEqualString', () => {
  it('matches equal passphrases', () => {
    expect(timingSafeEqualString('titan-war', 'titan-war')).toBe(true);
  });

  it('rejects mismatches and empty pairs', () => {
    expect(timingSafeEqualString('titan-war', 'Titan-War')).toBe(false);
    expect(timingSafeEqualString('abc', 'ab')).toBe(false);
  });
});

describe('catalogAllowsDrop', () => {
  const catalog = [
    { boss_key: 'Callisto', item_name: 'Tyrannical ring' },
    { boss_key: 'Vardorvis', item_name: 'Ultor ring' },
  ];

  it('matches boss/item case-insensitively', () => {
    expect(catalogAllowsDrop(catalog, 'callisto', 'Tyrannical Ring')).toBe(true);
    expect(catalogAllowsDrop(catalog, 'Vardorvis', 'missing')).toBe(false);
  });
});

describe('parsePluginData', () => {
  it('parses a JSON object and rejects arrays', () => {
    expect(parsePluginData('{"kc":12,"unique":true}')).toEqual({ kc: 12, unique: true });
    expect(() => parsePluginData('[]')).toThrow(/object/);
  });
});

describe('screenshot helpers', () => {
  it('sanitizes filenames', () => {
    expect(sanitizeScreenshotName('My Drop!!.png')).toBe('My_Drop__.png');
  });

  it('requires a blob and image type when asked', () => {
    expect(validateScreenshot(null)).toBe('screenshot file is required');
    const blob = new Blob(['x'], { type: 'text/plain' });
    expect(validateScreenshot(blob, { requireImageType: true })).toMatch(/PNG/);
    expect(
      validateScreenshot(new Blob(['x'], { type: 'image/png' }), { requireImageType: true }),
    ).toBeNull();
  });
});

describe('submitSeasonalDrop inbox-first', () => {
  it('stores the drop even when no Discord/sheet destination is configured', async () => {
    const db = mockInboxDb();
    const result = await submitSeasonalDrop({}, db, {
      activeEvent: { id: 'evt-1', seasonal_submission_target: 'discord' },
      boss: 'Callisto',
      item: 'Tyrannical ring',
      notes: '',
      screenshot: new Blob(['png'], { type: 'image/png' }),
      submitterRsn: 'Faal Kun',
      submittedBy: 'plugin:test (Faal Kun)',
      source: 'plugin',
      client: 'runelite-ironforged-clan-events',
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.body.inbox).toBe(true);
    expect(result.body.relayed).toBe(false);
    expect(result.body.submission_id).toBeTruthy();
    expect(db.statements.some((row) => String(row.sql).includes('INSERT INTO drop_inbox'))).toBe(
      true,
    );
  });
});
