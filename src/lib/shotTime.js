/**
 * Screenshot time vs tile open time. The plugin overlay prints the player's local clock with no zone
 * ("12/27/2026 2:26 PM" or "12/27/2026 14:26"); the site sends the browser's offset with each claim, which
 * turns that into UTC. Without an offset only a screenshot too early in every timezone counts as before.
 */

const OVERLAY_TIME = /(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?:\s*([AP])\.?M\.?)?/i;
const MINUTE = 60_000;
// Local clocks run from UTC-12 to UTC+14.
const MAX_BEHIND = 12 * 60 * MINUTE;

/** @returns {number|null} The overlay's wall-clock time as if it were UTC, or null when unreadable. */
export function parseOverlayTime(text) {
  const m = OVERLAY_TIME.exec(String(text || ''));
  if (!m) return null;
  const [, mo, d, y, h, min, ap] = m.map((v, i) => (i && i < 6 ? Number(v) : v));
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || min > 59) return null;
  let hour = h;
  if (ap) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (ap.toUpperCase() === 'P' ? 12 : 0);
  } else if (hour > 23) return null;
  return Date.UTC(y, mo - 1, d, hour, min);
}

/**
 * @param {string} shotText overlay time as read from the screenshot
 * @param {number|null} tzOffset the browser's getTimezoneOffset() at claim time (UTC minus local, minutes)
 * @param {string|null} openedAt when the tile opened for the team (UTC ISO)
 * @returns {{ shotAt: string|null, before: boolean }} shotAt is the UTC time when the offset is known
 */
export function checkShotTime(shotText, tzOffset, openedAt) {
  const local = parseOverlayTime(shotText);
  const opened = Date.parse(openedAt || '');
  if (local == null) return { shotAt: null, before: false };
  // shortcut: the offset is taken at claim time, so a DST change between the drop and the claim is off by an hour.
  if (Number.isInteger(tzOffset)) {
    const utc = local + tzOffset * MINUTE;
    // The overlay shows whole minutes, so the drop may be up to a minute after the time shown.
    return { shotAt: new Date(utc).toISOString(), before: utc + MINUTE <= opened };
  }
  return { shotAt: null, before: local + MAX_BEHIND + MINUTE <= opened };
}
