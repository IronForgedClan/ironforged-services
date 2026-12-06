/**
 * Images are stored as R2 keys and served by this Worker at /media/<key>, so no row holds a domain.
 * Key checks and URL building for routes/media.js and every route that stores or returns images.
 */

const MEDIA_PREFIXES = ['seasonal-drops/', 'homepage-slides/', 'rank-icons/'];

/** @returns {boolean} True for a servable key: one of the three prefixes, no traversal or odd characters. */
export function isMediaKey(key) {
  if (typeof key !== 'string' || !MEDIA_PREFIXES.some((p) => key.startsWith(p))) return false;
  // eslint-disable-next-line no-control-regex
  if (key.includes(String.fromCharCode(92)) || /[\u0000-\u001f]/.test(key)) return false;
  return key.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/**
 * The R2 key for a stored value: a key itself, or the key inside a full URL (older rows).
 * @returns {string|null} null when the value holds no key (relative static paths, foreign URLs, blanks).
 */
export function mediaKeyFromValue(value) {
  const v = String(value ?? '').trim();
  if (!v) return null;
  if (isMediaKey(v)) return v;
  let path = v;
  try {
    path = new URL(v).pathname;
  } catch {
    return null;
  }
  const m = path.match(/\/((?:seasonal-drops|homepage-slides|rank-icons)\/.+)$/);
  // Older homepage rows hold /clan/homepage-slides/file/<name> URLs; the R2 key has no `file/`.
  const key = m ? m[1].replace(/^homepage-slides\/file\//, 'homepage-slides/') : null;
  return key && isMediaKey(key) ? key : null;
}

/** @returns {string|null} `<origin>/media/<key>`, or the value unchanged when it holds no key. */
export function mediaUrl(origin, value) {
  const key = mediaKeyFromValue(value);
  if (key) return `${origin}/media/${key}`;
  return value == null || value === '' ? null : value;
}

/** Rank icon URL: bare filename or key goes under rank-icons/; blank falls back to `<fallbackKey>.png`. */
export function rankIconUrl(origin, value, fallbackKey) {
  const v = String(value ?? '').trim();
  const direct = mediaKeyFromValue(v);
  if (direct) return `${origin}/media/${direct}`;
  if (!v) return `${origin}/media/rank-icons/${fallbackKey}.png`;
  if (!/[/:]/.test(v)) return `${origin}/media/rank-icons/${v}`;
  return v;
}
