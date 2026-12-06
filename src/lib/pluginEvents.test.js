/**
 * Unit tests for lib/pluginEvents.js: sesh events reshaped into the public plugin events feed.
 */
import { describe, expect, it } from 'vitest';
import { normalizePluginEvent, normalizePluginEventsPayload } from './pluginEvents.js';

describe('normalizePluginEvent', () => {
  it('maps sesh fields onto the public plugin schema and drops authorId', () => {
    const event = normalizePluginEvent({
      title: 'Callisto!',
      description: 'Mass',
      startTime: '2026-08-15T15:00:00.000Z',
      endTime: '2026-08-15T16:00:00.000Z',
      location: 'The Wilderness',
      postedBy: 'Faal Kun',
      authorId: '272930860603277312',
      url: '',
    });

    expect(event).toEqual({
      name: 'Callisto!',
      description: 'Mass',
      startAt: '2026-08-15T15:00:00.000Z',
      endAt: '2026-08-15T16:00:00.000Z',
      host: 'Faal Kun',
      location: 'The Wilderness',
      url: '',
    });
    expect(event).not.toHaveProperty('authorId');
  });

  it('skips nameless rows', () => {
    expect(normalizePluginEvent({ title: '  ', postedBy: 'X' })).toBeNull();
    expect(normalizePluginEvent(null)).toBeNull();
  });
});

describe('normalizePluginEventsPayload', () => {
  it('sorts by startAt and reports count', () => {
    const payload = normalizePluginEventsPayload({
      success: true,
      timestamp: '2026-08-15T15:37:35.110Z',
      events: [
        { title: 'Later', startTime: '2026-08-20T19:00:00.000Z', postedBy: 'A' },
        { title: 'Sooner', startTime: '2026-08-15T15:00:00.000Z', postedBy: 'B' },
      ],
    });

    expect(payload.ok).toBe(true);
    expect(payload.source).toBe('ironforged-events');
    expect(payload.count).toBe(2);
    expect(payload.events.map((e) => e.name)).toEqual(['Sooner', 'Later']);
    expect(payload.updatedAt).toBe('2026-08-15T15:37:35.110Z');
  });
});
