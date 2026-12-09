/**
 * Recruitment applicants, read-only from a Google Sheet. The parser is pure; the reader uses the
 * service account with the readonly scope. Rows are personal data: never log them or put them in errors.
 */
import {
  createGoogleJWT,
  getGoogleAccessToken,
  getMissingGoogleServiceAccountSecrets,
} from '../routes/internal.js';

const COLUMNS = {
  applicant: 'applicant',
  referral: 'referral',
  'ironman type': 'ironmanType',
  'reached out to?': 'reachedOut',
  'if so, by who?': 'reachedOutBy',
  'time (24:00 + time zone)': 'time',
  notes: 'notes',
};

const norm = (s) =>
  String(s ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();

/**
 * @param {string[][]} values - Sheet values, header in row 1.
 * @returns {{ applicants: Array<Record<string, string|number>> }} Rows with an Applicant; `row` is 1-based.
 */
export function parseApplicants(values) {
  const [header = [], ...rows] = values || [];
  const index = {};
  header.forEach((h, i) => {
    const key = COLUMNS[norm(h)];
    if (key && !(key in index)) index[key] = i;
  });
  const cell = (r, key) => String(r[index[key]] ?? '').trim();
  const applicants = [];
  rows.forEach((r, i) => {
    if (!cell(r, 'applicant')) return;
    const out = { row: i + 2 };
    for (const key of Object.values(COLUMNS)) out[key] = cell(r, key);
    applicants.push(out);
  });
  return { applicants };
}

/** Per-isolate cache, 60 s. */
const TTL_MS = 60_000;
let cache = { at: 0, value: null };

/**
 * @param {object} env
 * @returns {Promise<{ applicants: object[], count: number, fetchedAt: string, cached: boolean }>}
 * @throws {Error} with `status` 503 when unconfigured, 502 on any upstream failure.
 */
export async function loadApplicants(env) {
  if (!env.APPLICANTS_SHEET_ID || getMissingGoogleServiceAccountSecrets(env).length > 0) {
    throw Object.assign(new Error('applicants sheet not configured'), { status: 503 });
  }
  const now = Date.now();
  if (cache.value && now - cache.at < TTL_MS) return { ...cache.value, cached: true };
  try {
    const jwt = await createGoogleJWT(
      env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
      env.GOOGLE_PRIVATE_KEY,
      'https://www.googleapis.com/auth/spreadsheets.readonly',
    );
    const token = await getGoogleAccessToken(jwt);
    const res = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(env.APPLICANTS_SHEET_ID)}/values/A:Z`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!res.ok) throw new Error('sheet read failed');
    const { applicants } = parseApplicants((await res.json()).values);
    const value = { applicants, count: applicants.length, fetchedAt: new Date(now).toISOString() };
    cache = { at: now, value };
    return { ...value, cached: false };
  } catch {
    throw Object.assign(new Error('applicants sheet unavailable'), { status: 502 });
  }
}

/** Test hook: drop the isolate cache. */
export function resetApplicantsCache() {
  cache = { at: 0, value: null };
}
