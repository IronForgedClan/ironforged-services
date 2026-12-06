/** GET|HEAD /media/<key>: public, streams an image (drop screenshots, homepage photos, rank icons) from SUBMISSIONS_BUCKET by its R2 key. */
import { error } from '../utils/response.js';
import { isMediaKey } from '../lib/media.js';

export async function handleMediaRoutes(request, env, url) {
  if (!url.pathname.startsWith('/media/')) return null;
  if (request.method !== 'GET' && request.method !== 'HEAD')
    return error('Method not allowed', 405);
  let key;
  try {
    key = decodeURIComponent(url.pathname.slice('/media/'.length));
  } catch {
    return error('Not found', 404);
  }
  if (!isMediaKey(key) || !env.SUBMISSIONS_BUCKET) return error('Not found', 404);
  const obj = await env.SUBMISSIONS_BUCKET.get(key);
  if (!obj) return error('Not found', 404);
  const headers = {
    'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
    'Cache-Control': 'public, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
  };
  if (obj.httpEtag) headers.ETag = obj.httpEtag;
  return new Response(request.method === 'HEAD' ? null : obj.body, { headers });
}
