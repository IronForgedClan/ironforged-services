/**
 * Homepage slider photos under /clan/homepage-slides, for the homepage and the staff Event Photos page.
 * - GET /clan/homepage-slides, GET /clan/homepage-slides/file/:name: public (the list is cached a minute)
 * - GET /all, POST /, PUT /order, PATCH|DELETE /:id: signed in + Events Team brigadier+ (viewerHasEventsPhotoAccess)
 */
import { json, error } from '../utils/response.js';
import { getAuthUser } from '../utils/auth.js';
import { viewerHasEventsPhotoAccess } from '../lib/staffRank.js';
import { auditUser } from '../lib/audit.js';
import { mediaUrl } from '../lib/media.js';
import {
  addSlide,
  deleteSlide,
  ensureHomepageSeed,
  listSlides,
  parseCaption,
  reorderSlides,
  updateSlide,
} from '../lib/homepageSlides.js';

const BASE = '/clan/homepage-slides';
const MAX_BYTES = 10 * 1024 * 1024;
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const CACHE_KEY = () => new Request('https://homepage-slides.internal/v1');
const purge = () => caches.default.delete(CACHE_KEY());
/** Stored image_url is an R2 key (or a static site path); responses carry a URL on the request's API host. */
const present = (s, origin) => ({
  ...s,
  image_url: mediaUrl(origin, s.image_url),
  imageUrl: mediaUrl(origin, s.image_url),
});

/** The cache holds raw rows (keys), so one entry serves every host. */
async function publicList(env, origin) {
  let rows;
  const hit = await caches.default.match(CACHE_KEY());
  if (hit) rows = (await hit.json()).slides;
  else {
    await ensureHomepageSeed(env.EVENT_TRACK_DB);
    rows = (await listSlides(env.EVENT_TRACK_DB)).map(({ id, image_url, caption }) => ({
      id,
      image_url,
      caption,
    }));
    await caches.default.put(
      CACHE_KEY(),
      json({ slides: rows }, 200, { 'Cache-Control': 'public, max-age=60' }),
    );
  }
  const slides = rows.map((s) => {
    const { id, image_url, imageUrl, caption } = present(s, origin);
    return { id, image_url, imageUrl, caption };
  });
  return json({ slides }, 200, { 'Cache-Control': 'public, max-age=60' });
}

const FILE_PATH = /^\/clan\/homepage-slides\/file\/([0-9a-f-]{36}\.(?:png|jpg|webp))$/;

/** GET .../file/:name — an uploaded photo, served from R2 by the API (staging storage has no public address). */
async function serveFile(env, name) {
  const obj = await env.SUBMISSIONS_BUCKET.get(`homepage-slides/${name}`);
  if (!obj) return error('Photo not found', 404);
  return new Response(obj.body, {
    headers: {
      'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/** @returns A Response for /clan/homepage-slides paths, or null for other paths. */
export async function handleHomepageSlideRoutes(request, env, url) {
  const { pathname } = url;
  if (pathname !== BASE && !pathname.startsWith(`${BASE}/`)) return null;
  const { method } = request;
  const db = env.EVENT_TRACK_DB;

  if (method === 'GET' && pathname === BASE) return publicList(env, url.origin);
  if (method === 'GET' && pathname.startsWith(`${BASE}/file/`)) {
    const m = pathname.match(FILE_PATH);
    return m ? serveFile(env, m[1]) : error('Photo not found', 404);
  }

  const user = await getAuthUser(request, env);
  if (!user) return error('Not authenticated', 401);
  if (!(await viewerHasEventsPhotoAccess(user, env))) {
    return error('Event Photos need brigadier rank or higher on the Events Team', 403);
  }

  if (method === 'GET' && pathname === `${BASE}/all`) {
    await ensureHomepageSeed(db);
    return json({
      slides: (await listSlides(db, { includeHidden: true })).map((s) => present(s, url.origin)),
    });
  }

  if (method === 'POST' && pathname === BASE) {
    let form;
    try {
      form = await request.formData();
    } catch {
      return error('Expected a multipart upload', 400);
    }
    const file = form.get('file');
    if (!file || typeof file === 'string') return error('No file', 400);
    const ext = EXT[file.type];
    if (!ext) return error('Photos must be PNG, JPG or WebP', 400);
    if (file.size > MAX_BYTES) return error('Photos must be 10 MB or smaller', 400);
    let caption;
    try {
      caption = parseCaption(form.get('caption'));
    } catch {
      return error('Caption must be 120 characters or fewer', 400);
    }
    await ensureHomepageSeed(db);
    const name = `${crypto.randomUUID()}.${ext}`;
    const key = `homepage-slides/${name}`;
    try {
      await env.SUBMISSIONS_BUCKET.put(key, file.stream(), {
        httpMetadata: { contentType: file.type },
      });
    } catch {
      return error('Could not store the photo. Try again.', 503);
    }
    const slide = await addSlide(db, {
      image_url: key,
      r2_key: key,
      caption,
      created_by: user.discord_id,
    });
    await purge();
    await auditUser(env, user, 'homepage_slide_add', { id: slide.id, caption }, request);
    return json({ slide: present(slide, url.origin) }, 201);
  }

  if (method === 'PUT' && pathname === `${BASE}/order`) {
    const body = await request.json().catch(() => null);
    if (!(await reorderSlides(db, body?.ids)))
      return error('Order must list every photo exactly once', 400);
    await purge();
    await auditUser(env, user, 'homepage_slide_order', { count: body.ids.length }, request);
    return json({ ok: true });
  }

  const idMatch = pathname.match(/^\/clan\/homepage-slides\/([^/]+)$/);
  const id = idMatch ? decodeURIComponent(idMatch[1]) : null;
  if (id && method === 'PATCH') {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') return error('Expected JSON', 400);
    const patch = {};
    if ('caption' in body) {
      try {
        patch.caption = parseCaption(body.caption);
      } catch {
        return error('Caption must be 120 characters or fewer', 400);
      }
    }
    if ('hidden' in body) patch.hidden = Boolean(body.hidden);
    const slide = await updateSlide(db, id, patch);
    if (!slide) return error('Photo not found', 404);
    await purge();
    await auditUser(env, user, 'homepage_slide_update', { id, ...patch }, request);
    return json({ slide: present(slide, url.origin) });
  }
  if (id && method === 'DELETE') {
    const slide = await deleteSlide(db, id);
    if (!slide) return error('Photo not found', 404);
    if (slide.r2_key) await env.SUBMISSIONS_BUCKET.delete(slide.r2_key).catch(() => {});
    await purge();
    await auditUser(env, user, 'homepage_slide_delete', { id, caption: slide.caption }, request);
    return json({ ok: true });
  }

  return error('Not found', 404);
}
