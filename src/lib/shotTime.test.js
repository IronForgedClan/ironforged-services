import { describe, expect, it } from 'vitest';
import { checkShotTime, parseOverlayTime } from './shotTime.js';

describe('parseOverlayTime', () => {
  it('reads both overlay clocks', () => {
    expect(parseOverlayTime('Santa Party Hat 12/27/2026 2:26 PM')).toBe(
      Date.UTC(2026, 11, 27, 14, 26),
    );
    expect(parseOverlayTime('12/27/2026 12:05 AM')).toBe(Date.UTC(2026, 11, 27, 0, 5));
    expect(parseOverlayTime('1/2/2027 14:26')).toBe(Date.UTC(2027, 0, 2, 14, 26));
    expect(parseOverlayTime('')).toBeNull();
    expect(parseOverlayTime('13/40/2026 2:26 PM')).toBeNull();
  });
});

describe('checkShotTime', () => {
  const opened = '2026-12-27T20:00:00.000Z';
  it('converts with the browser offset and compares to the open time', () => {
    // UTC-5 (offset 300): 2:26 PM local is 19:26 UTC, before 20:00.
    expect(checkShotTime('12/27/2026 2:26 PM', 300, opened)).toEqual({
      shotAt: '2026-12-27T19:26:00.000Z',
      before: true,
    });
    // 3:00 PM local is exactly 20:00 UTC: same minute, not before.
    expect(checkShotTime('12/27/2026 3:00 PM', 300, opened).before).toBe(false);
  });
  it('without an offset only flags a time too early in every timezone', () => {
    expect(checkShotTime('12/27/2026 7:00 AM', null, opened)).toEqual({
      shotAt: null,
      before: true,
    });
    expect(checkShotTime('12/27/2026 9:00 AM', null, opened).before).toBe(false);
  });
  it('does nothing without a readable time or an open time', () => {
    expect(checkShotTime('', 300, opened)).toEqual({ shotAt: null, before: false });
    expect(checkShotTime('12/27/2026 2:26 PM', 300, null).before).toBe(false);
  });
});
