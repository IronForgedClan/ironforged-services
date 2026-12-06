import { describe, expect, it } from 'vitest';
import {
  buildDropInboxListQuery,
  dropInEventWindow,
  escapeLike,
  presentDropInboxRow,
  resolveInboxScreenshotKey,
} from './dropInbox.js';
import { catalogAllowsDrop } from './seasonalDropSubmit.js';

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
});

describe('event window + catalog claim', () => {
  const event = { starts_at: '2026-08-01T00:00:00.000Z', ends_at: '2026-08-20T00:00:00.000Z' };
  const catalog = [{ boss_key: 'Callisto', item_name: 'Tyrannical ring' }];

  it('keeps in-window catalog matches', () => {
    const row = {
      created_at: '2026-08-15T12:00:00.000Z',
      boss: 'callisto',
      item: 'Tyrannical Ring',
    };
    expect(dropInEventWindow(row, event)).toBe(true);
    expect(catalogAllowsDrop(catalog, row.boss, row.item)).toBe(true);
  });

  it('rejects outside the window or unknown items', () => {
    expect(dropInEventWindow({ created_at: '2026-07-01T00:00:00.000Z' }, event)).toBe(false);
    expect(catalogAllowsDrop(catalog, 'Callisto', 'Dragon bones')).toBe(false);
  });
});
