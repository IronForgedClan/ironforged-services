/**
 * Unit tests for lib/dropInboxConfig.js: the drop relay target and the seasonal event id and
 * passphrase field aliases.
 */
import { describe, expect, it } from 'vitest';
import {
  normalizeDropRelayTarget,
  pickSeasonalEventId,
  pickSeasonalEventPassphrase,
} from './dropInboxConfig.js';

describe('normalizeDropRelayTarget', () => {
  it('keeps sheet and api, defaults everything else to discord', () => {
    expect(normalizeDropRelayTarget('sheet')).toBe('sheet');
    expect(normalizeDropRelayTarget('API')).toBe('api');
    expect(normalizeDropRelayTarget('discord')).toBe('discord');
    expect(normalizeDropRelayTarget('')).toBe('discord');
    expect(normalizeDropRelayTarget('webhook')).toBe('discord');
  });
});

describe('seasonal event field aliases', () => {
  it('prefers Seasonal Event ID over plugin_keyword', () => {
    expect(pickSeasonalEventId({ seasonal_event_id: 'titans_2026', plugin_keyword: 'old' })).toBe(
      'titans_2026',
    );
    expect(pickSeasonalEventId({ plugin_keyword: 'if_event_list_rl_v1' })).toBe(
      'if_event_list_rl_v1',
    );
    expect(pickSeasonalEventId({})).toBeUndefined();
  });

  it('prefers Seasonal Event Passphrase over passphrase', () => {
    expect(
      pickSeasonalEventPassphrase({
        seasonal_event_passphrase: 'shown-on-overlay',
        passphrase: 'old',
      }),
    ).toBe('shown-on-overlay');
    expect(pickSeasonalEventPassphrase({ passphrase: 'secret' })).toBe('secret');
    expect(pickSeasonalEventPassphrase({})).toBeUndefined();
  });
});
