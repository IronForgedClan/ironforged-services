/**
 * R2 helpers for the staff storage browser.
 * Catalog mirrors the wrangler.jsonc R2 bindings (one logical id per bound bucket).
 */

const MAX_LIST = 100;

/**
 * Logical buckets bound on the gateway worker.
 * `id` is the admin API / UI key; `binding` is the wrangler env key.
 */
export const R2_BUCKET_CATALOG = [
  {
    id: 'submissions',
    binding: 'SUBMISSIONS_BUCKET',
    label: 'submissions',
    description: 'Clan / seasonal drop screenshots',
    defaultPrefix: 'seasonal-drops/',
    publicUrlVar: 'R2_PUBLIC_URL',
  },
  {
    id: 'event-submissions',
    binding: 'EVENT_SUBMISSIONS_BUCKET',
    label: 'event-submissions',
    description: 'Event submission assets',
    defaultPrefix: '',
    publicUrlVar: 'R2_EVENT_PUBLIC_URL',
  },
];

/**
 * @param {object} env
 * @param {string} [publicUrlVar]
 * @returns {string|null}
 */
function publicBaseFor(env, publicUrlVar) {
  const raw = env[publicUrlVar] || env.R2_PUBLIC_URL;
  return raw ? String(raw).replace(/\/$/, '') : null;
}

/**
 * @param {object} env
 * @returns {Array<{
 *   id: string,
 *   label: string,
 *   description: string,
 *   binding: string,
 *   defaultPrefix: string,
 *   available: boolean,
 *   publicBase: string|null,
 * }>}
 */
export function listBoundBuckets(env) {
  return R2_BUCKET_CATALOG.map((entry) => ({
    id: entry.id,
    label: entry.label,
    description: entry.description,
    binding: entry.binding,
    defaultPrefix: entry.defaultPrefix,
    available: Boolean(env[entry.binding]),
    publicBase: publicBaseFor(env, entry.publicUrlVar),
  }));
}

/**
 * @param {object} env
 * @param {string|null|undefined} bucketId
 * @returns {{
 *   id: string,
 *   label: string,
 *   binding: string,
 *   defaultPrefix: string,
 *   bucket: R2Bucket,
 *   publicBase: string|null,
 * }|null}
 */
export function resolveBucket(env, bucketId) {
  const wanted = String(bucketId || 'submissions').trim() || 'submissions';
  const entry =
    R2_BUCKET_CATALOG.find((b) => b.id === wanted) ||
    R2_BUCKET_CATALOG.find((b) => b.id === 'submissions') ||
    R2_BUCKET_CATALOG[0];
  if (!entry) return null;
  const bucket = env[entry.binding];
  if (!bucket) return null;
  return {
    id: entry.id,
    label: entry.label,
    binding: entry.binding,
    defaultPrefix: entry.defaultPrefix,
    bucket,
    publicBase: publicBaseFor(env, entry.publicUrlVar),
  };
}

/**
 * Back-compat helper for clan upload paths that always use submissions.
 * @param {object} env
 * @returns {{ bucket: R2Bucket, publicBase: string|null }|null}
 */
export function resolveSubmissionsBucket(env) {
  const resolved = resolveBucket(env, 'submissions');
  if (!resolved) return null;
  return { bucket: resolved.bucket, publicBase: resolved.publicBase };
}

/**
 * @param {string} key
 * @returns {boolean}
 */
export function isSafeObjectKey(key) {
  const k = String(key || '');
  if (!k || k.length > 1024) return false;
  if (k.includes('..') || k.startsWith('/') || k.includes('\\')) return false;
  return true;
}

/**
 * @param {R2Bucket} bucket
 * @param {{ prefix?: string, cursor?: string, limit?: number }} opts
 */
export async function listObjects(bucket, opts = {}) {
  const limit = Math.min(Math.max(1, Number(opts.limit) || 50), MAX_LIST);
  const listed = await bucket.list({
    prefix: opts.prefix ? String(opts.prefix) : undefined,
    cursor: opts.cursor ? String(opts.cursor) : undefined,
    limit,
  });
  const objects = (listed.objects || []).map((o) => ({
    key: o.key,
    size: o.size,
    uploaded: o.uploaded ? new Date(o.uploaded).toISOString() : null,
    httpEtag: o.httpEtag || null,
    contentType: o.httpMetadata?.contentType || null,
  }));
  return {
    objects,
    truncated: Boolean(listed.truncated),
    cursor: listed.truncated ? listed.cursor : null,
    delimitedPrefixes: listed.delimitedPrefixes || [],
  };
}

/**
 * @param {R2Bucket} bucket
 * @param {string} key
 * @param {string|null} publicBase
 */
export async function headObject(bucket, key, publicBase) {
  if (!isSafeObjectKey(key)) return { error: 'Invalid key', status: 400 };
  const obj = await bucket.head(key);
  if (!obj) return { error: 'Not found', status: 404 };
  return {
    key,
    size: obj.size,
    uploaded: obj.uploaded ? new Date(obj.uploaded).toISOString() : null,
    httpEtag: obj.httpEtag || null,
    contentType: obj.httpMetadata?.contentType || null,
    customMetadata: obj.customMetadata || {},
    url: publicBase ? `${publicBase}/${key}` : null,
  };
}

/**
 * @param {R2Bucket} bucket
 * @param {string} key
 */
export async function deleteObject(bucket, key) {
  if (!isSafeObjectKey(key)) return { error: 'Invalid key', status: 400 };
  const existing = await bucket.head(key);
  if (!existing) return { error: 'Not found', status: 404 };
  await bucket.delete(key);
  return { ok: true, key };
}

export { MAX_LIST };
