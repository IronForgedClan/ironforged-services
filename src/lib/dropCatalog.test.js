import { describe, expect, it } from 'vitest';
import catalogSeed from '../data/dropCatalog.seed.json';
import {
  BULK_ENABLED_ID_CHUNK,
  catalogPairKey,
  enabledSubmitItems,
  isCatalogEnabled,
  partitionSheetImport,
  planBulkEnabledUpdate,
  parseOptionalItemId,
  presentDropCatalogRow,
  toPluginCatalogRow,
  toSubmitCatalogItem,
} from './dropCatalog.js';

describe('catalogPairKey', () => {
  it('normalizes boss/item pairs', () => {
    expect(catalogPairKey('Callisto', 'Tyrannical Ring')).toBe(
      catalogPairKey('callisto', 'tyrannical_ring'),
    );
  });
});

describe('presentDropCatalogRow', () => {
  it('normalizes enabled and numbers', () => {
    expect(
      presentDropCatalogRow({
        id: 'c1',
        boss: 'Callisto',
        item: 'Tyrannical ring',
        boss_key: 'callisto',
        item_key: 'tyrannical ring',
        enabled: 1,
        base_damage: '2500',
        available_at: '',
        item_image_url: null,
        source: 'sheet',
        created_at: '2026-08-15T00:00:00.000Z',
        updated_at: '2026-08-15T00:00:00.000Z',
      }),
    ).toMatchObject({
      id: 'c1',
      enabled: true,
      base_damage: 2500,
      available_at: null,
      item_image_url: '',
      item_id: null,
    });
  });

  it('passes through OSRS item ids', () => {
    expect(presentDropCatalogRow({ item: 'Tyrannical ring', item_id: '12603' }).item_id).toBe(
      12603,
    );
  });

  it('returns null for missing rows', () => {
    expect(presentDropCatalogRow(null)).toBeNull();
  });
});

describe('enabledSubmitItems', () => {
  it('keeps only enabled rows in submit shape', () => {
    const items = enabledSubmitItems([
      { boss: 'Callisto', item: 'Tyrannical ring', enabled: 1, base_damage: 100 },
      { boss: 'Vardorvis', item: 'Ultor ring', enabled: 0, base_damage: 200 },
    ]);
    expect(items).toEqual([
      {
        boss_key: 'Callisto',
        item_name: 'Tyrannical ring',
        base_damage: 100,
        available_at: null,
        item_image_url: '',
        item_id: null,
      },
    ]);
  });
});

describe('partitionSheetImport', () => {
  it('skips existing and duplicate sheet rows', () => {
    const existing = new Set([catalogPairKey('Callisto', 'Tyrannical ring')]);
    const { toInsert, skipped } = partitionSheetImport(
      [
        { boss_key: 'Callisto', item_name: 'Tyrannical ring', base_damage: 1 },
        { boss_key: 'Vardorvis', item_name: 'Ultor ring', base_damage: 2 },
        { boss_key: 'vardorvis', item_name: 'Ultor Ring', base_damage: 3 },
        { boss_key: '', item_name: 'Nope' },
      ],
      existing,
    );
    expect(skipped).toBe(2);
    expect(toInsert).toHaveLength(1);
    expect(toInsert[0].item).toBe('Ultor ring');
  });
});

describe('dropCatalog.seed.json', () => {
  it('has unique boss/item pairs from the Titans snapshot', () => {
    const keys = catalogSeed.map((row) => catalogPairKey(row.boss, row.item));
    expect(keys.length).toBeGreaterThan(300);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('has OSRS item ids except event-meta rows', () => {
    const missing = catalogSeed.filter((row) => row.item_id == null);
    expect(missing.length).toBeGreaterThan(0);
    expect(missing.every((row) => /^(Completion Time|Generic Drop)$/i.test(row.item))).toBe(true);
    expect(catalogSeed.filter((row) => Number.isInteger(row.item_id)).length).toBeGreaterThan(300);
    expect(catalogSeed.find((row) => row.item === 'Tyrannical ring')?.item_id).toBe(12603);
    expect(catalogSeed.find((row) => row.item === 'Twisted bow')?.item_id).toBe(20997);
  });
});

describe('parseOptionalItemId', () => {
  it('accepts blank or a positive integer', () => {
    expect(parseOptionalItemId('')).toBeNull();
    expect(parseOptionalItemId(12603)).toBe(12603);
    expect(() => parseOptionalItemId('fang')).toThrow(/positive integer/);
  });
});

describe('planBulkEnabledUpdate', () => {
  it('builds one IN-clause update per chunk', () => {
    const ids = Array.from({ length: BULK_ENABLED_ID_CHUNK + 2 }, (_, i) => `id-${i}`);
    const plans = planBulkEnabledUpdate(ids, false, '2026-08-15T00:00:00.000Z');
    expect(plans).toHaveLength(2);
    expect(plans[0].sql).toContain('WHERE id IN (');
    expect(plans[0].params[0]).toBe(0);
    expect(plans[0].params.slice(2)).toHaveLength(BULK_ENABLED_ID_CHUNK);
    expect(plans[1].params.slice(2)).toEqual(['id-80', 'id-81']);
  });
});

describe('isCatalogEnabled / toSubmitCatalogItem', () => {
  it('treats 1/true as enabled', () => {
    expect(isCatalogEnabled(1)).toBe(true);
    expect(isCatalogEnabled(0)).toBe(false);
    expect(toSubmitCatalogItem({ boss_key: 'Zulrah', item_name: 'Tanzanite fang' }).boss_key).toBe(
      'Zulrah',
    );
  });

  it('exposes item_id and itemId on the plugin catalog row', () => {
    expect(
      toPluginCatalogRow({
        boss_key: 'Callisto',
        item_name: 'Tyrannical ring',
        base_damage: 2925,
        item_image_url: '',
        item_id: 12603,
      }),
    ).toMatchObject({
      boss: 'Callisto',
      item: 'Tyrannical ring',
      item_id: 12603,
      itemId: 12603,
    });
    expect(
      toPluginCatalogRow({
        boss: 'Zulrah',
        item: 'Tanzanite fang',
        item_id: 12922,
      }),
    ).toMatchObject({
      boss: 'Zulrah',
      item: 'Tanzanite fang',
      item_id: 12922,
      itemId: 12922,
    });
  });
});
