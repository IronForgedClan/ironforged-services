/**
 * Unit tests for lib/dropInbox.js: LIKE escaping, row presentation, screenshot keys and the staff
 * list query.
 */
import { describe, expect, it } from 'vitest';
import {
  buildDropInboxListQuery,
  escapeLike,
  presentDropInboxRow,
  resolveInboxScreenshotKey,
} from './dropInbox.js';

describe('escapeLike', () => {
  it('escapes LIKE wildcards', () => {
    expect(escapeLike('100%_sure\\')).toBe('100\\%\\_sure\\\\');
  });
});

describe('presentDropInboxRow', () => {
  it('normalizes a stored row', () => {
    const presented = presentDropInboxRow({
      id: 'd1',
      rsn: 'Faal Kun',
      boss: 'Callisto',
      item: 'Tyrannical ring',
      notes: null,
      data_json: '{"kc":12}',
      screenshot_url: 'https://cdn.example/drop.png',
      client: 'runelite-ironforged-clan-events',
      source: 'plugin',
      submitted_by: 'plugin:rl (Faal Kun)',
      submitted_by_discord_id: '',
      reviewed_status: 'pending',
      created_at: '2026-08-15T16:00:00.000Z',
    });
    expect(presented).toMatchObject({
      id: 'd1',
      rsn: 'Faal Kun',
      data: { kc: 12 },
      notes: '',
      event_id: null,
      reviewed_status: 'pending',
      item_name: 'Tyrannical ring',
      date: '2026-08-15',
      time: '16:00:00',
      screenshot_available: true,
    });
  });

  it('flattens plugin payload fields onto the row', () => {
    const presented = presentDropInboxRow({
      id: 'd2',
      rsn: 'Faal Kun',
      boss: 'Callisto',
      item: 'Tyrannical ring',
      data_json: JSON.stringify({
        clan: 'Iron Forged',
        item_id: 12603,
        item_name: 'Tyrannical ring',
        date: '2026-08-15',
        time: '18:20:00',
        event_passphrase: 'shown-on-overlay',
        screenshot_key: 'seasonal-drops/notable_drops/1-drop.png',
      }),
      screenshot_url: null,
      source: 'plugin',
      reviewed_status: 'pending',
      created_at: '2026-08-15T16:00:00.000Z',
    });
    expect(presented).toMatchObject({
      clan: 'Iron Forged',
      item_id: 12603,
      item_name: 'Tyrannical ring',
      date: '2026-08-15',
      time: '18:20:00',
      event_passphrase: 'shown-on-overlay',
      screenshot_key: 'seasonal-drops/notable_drops/1-drop.png',
      screenshot_available: true,
    });
  });

  it('returns null for missing rows', () => {
    expect(presentDropInboxRow(null)).toBeNull();
  });
});

describe('resolveInboxScreenshotKey', () => {
  it('prefers the stored R2 key and falls back to a public seasonal-drops URL', () => {
    expect(
      resolveInboxScreenshotKey(
        { screenshot_url: 'https://imgs.example/seasonal-drops/notable_drops/1.png' },
        { screenshot_key: 'seasonal-drops/notable_drops/stored.png' },
      ),
    ).toBe('seasonal-drops/notable_drops/stored.png');
    expect(
      resolveInboxScreenshotKey({
        screenshot_url: 'https://imgs.example.com/seasonal-drops/notable_drops/9-drop.png',
      }),
    ).toBe('seasonal-drops/notable_drops/9-drop.png');
  });
});

describe('buildDropInboxListQuery', () => {
  it('defaults to pending and clamps limit', () => {
    const query = buildDropInboxListQuery({ limit: 999 });
    expect(query.sql).toContain('reviewed_status = ?');
    expect(query.params).toEqual(['pending']);
    expect(query.limit).toBe(100);
  });

  it('searches rsn/boss/item and skips status when all', () => {
    const query = buildDropInboxListQuery({ status: 'all', q: 'callisto', source: 'plugin' });
    expect(query.sql).not.toContain('reviewed_status = ?');
    expect(query.sql).toContain('rsn LIKE ?');
    expect(query.params[0]).toBe('plugin');
    expect(query.params[1]).toBe('%callisto%');
  });

  it('sort=team orders by team slot, teamless rows last, newest first within a team', () => {
    expect(buildDropInboxListQuery({ sort: 'team' }).sql).toContain(
      'ORDER BY team_slot IS NULL, team_slot, created_at DESC',
    );
    expect(buildDropInboxListQuery({ sort: 'nope' }).sql).toContain('ORDER BY created_at DESC');
  });

  it("ai=unverified lists checks that weren't likely valid", () => {
    const query = buildDropInboxListQuery({ status: 'all', ai: 'unverified' });
    expect(query.sql).toContain("ai_verdict IN ('likely_invalid', 'unsure')");
  });
});
