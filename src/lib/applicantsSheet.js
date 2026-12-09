/**
 * Recruitment applicants, read from the sheet's public CSV export. No Google credential is held, so
 * nothing here can write to the sheet. Rows are personal data: never log them or put them in errors.
 */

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
 * RFC 4180 parser: quoted fields, "" escapes, commas and newlines inside quotes, CRLF or LF.
 * @param {string} text
 * @returns {string[][]}
 */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') field += text[++i];
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  if (field || row.length) rows.push([...row, field]);
  return rows;
}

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
  if (!env.APPLICANTS_SHEET_ID) {
    throw Object.assign(new Error('applicants sheet not configured'), { status: 503 });
  }
  const now = Date.now();
  if (cache.value && now - cache.at < TTL_MS) return { ...cache.value, cached: true };
  try {
    const res = await fetch(
      `https://docs.google.com/spreadsheets/d/${encodeURIComponent(env.APPLICANTS_SHEET_ID)}/export?format=csv`,
      { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(10_000) },
    );
    // A non-public sheet answers 200 with an HTML sign-in page.
    if (!res.ok || !(res.headers.get('content-type') || '').includes('text/csv')) {
      throw new Error('sheet read failed');
    }
    const { applicants } = parseApplicants(parseCsv(await res.text()));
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
