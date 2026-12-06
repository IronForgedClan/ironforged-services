/**
 * Tests for the homepage slide store (seeding, ordering, removal) and its routes.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';
import {
  addSlide,
  deleteSlide,
  ensureHomepageSeed,
  listSlides,
  parseCaption,
  reorderSlides,
  updateSlide,
} from '../src/lib/homepageSlides.js';

const db = () => env.EVENT_TRACK_DB;
const ids = async (opts = { includeHidden: true }) =>
  (await listSlides(db(), opts)).map((s) => s.id);

let testEnv;
const tokens = {};
const call = (r) => worker.fetch(r, testEnv, createExecutionContext());
const req = (path, who, method = 'GET', body) =>
  call(apiRequest(path, { token: tokens[who], method, body }));
const upload = (who, file, caption = '') => {
  const form = new FormData();
  form.append('file', file);
  form.append('caption', caption);
  return call(
    new Request('https://api.example.com/clan/homepage-slides', {
      method: 'POST',
      headers: { Cookie: `auth_token=${tokens[who]}` },
      body: form,
    }),
  );
};
const png = (bytes = 64) => new File([new Uint8Array(bytes)], 'shot.png', { type: 'image/png' });
const r2Keys = async () =>
  (await env.SUBMISSIONS_BUCKET.list({ prefix: 'homepage-slides/' })).objects.map((o) => o.key);

beforeAll(async () => {
  testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
  await initTestTables(testEnv);
  const seed = async (key, id, opts) =>
    (tokens[key] = (await seedAuthUser(testEnv, { discordId: id, ...opts })).token);
  await seed('editor', '400000000000000001', {
    roleNames: ['brigadier'],
    permissions: ['is_events_team_member'],
  });
  await seed('editorByRole', '400000000000000002', { roleNames: ['Brigadiers', 'Events Team'] });
  await seed('brigNoTeam', '400000000000000003', { roleNames: ['brigadier'] });
  await seed('marshalNoTeam', '400000000000000004', { roleNames: ['marshal'] });
  await seed('staffOnTeam', '400000000000000005', {
    roleNames: ['staff'],
    permissions: ['is_events_team_member'],
  });
});

async function reset() {
  await db().prepare('DELETE FROM homepage_slides').run();
  await db().prepare("DELETE FROM clan_app_config WHERE key = 'homepage_slides.seeded'").run();
}

describe('homepage slide store', () => {
  beforeEach(reset);

  it('seeds the 14 built-in photos once, in order', async () => {
    await ensureHomepageSeed(db());
    const slides = await listSlides(db(), { includeHidden: true });
    expect(slides).toHaveLength(14);
    expect(slides[0]).toMatchObject({
      caption: 'Three year anniversary',
      image_url: '/clan-slideshow/3year_annivsary.webp',
      r2_key: null,
      hidden: false,
    });
    expect(slides.find((s) => s.caption === 'Olm goes down')?.image_url).toBe(
      '/clan-slideshow/olm%20burn.webp',
    );
    await ensureHomepageSeed(db());
    expect(await ids()).toHaveLength(14);
  });

  it('seeds once even when two first requests race', async () => {
    await Promise.all([
      ensureHomepageSeed(db()),
      ensureHomepageSeed(db()),
      ensureHomepageSeed(db()),
    ]);
    expect(await ids()).toHaveLength(14);
  });

  it('does not reseed after staff remove everything', async () => {
    await ensureHomepageSeed(db());
    for (const id of await ids()) await deleteSlide(db(), id);
    await ensureHomepageSeed(db());
    expect(await ids()).toEqual([]);
  });

  it('appends, hides, and lists visible only when asked', async () => {
    const a = await addSlide(db(), {
      image_url: 'https://x/a.png',
      r2_key: 'homepage-slides/a.png',
      caption: 'A',
      created_by: '1',
    });
    const b = await addSlide(db(), {
      image_url: 'https://x/b.png',
      r2_key: null,
      caption: null,
      created_by: '1',
    });
    expect(await ids()).toEqual([a.id, b.id]);
    expect(await updateSlide(db(), a.id, { hidden: true, caption: 'A2' })).toMatchObject({
      hidden: true,
      caption: 'A2',
    });
    expect(await ids({ includeHidden: false })).toEqual([b.id]);
    expect(await updateSlide(db(), 'missing', { caption: 'x' })).toBeNull();
  });

  it('reorders only with exactly the current ids', async () => {
    const a = (await addSlide(db(), { image_url: 'a', caption: null })).id;
    const b = (await addSlide(db(), { image_url: 'b', caption: null })).id;
    const c = (await addSlide(db(), { image_url: 'c', caption: null })).id;
    expect(await reorderSlides(db(), [a, b])).toBe(false);
    expect(await reorderSlides(db(), [a, b, c, 'extra'])).toBe(false);
    expect(await reorderSlides(db(), [a, a, b])).toBe(false);
    expect(await ids()).toEqual([a, b, c]);
    expect(await reorderSlides(db(), [c, a, b])).toBe(true);
    expect(await ids()).toEqual([c, a, b]);
  });

  it('returns the removed row so its R2 object can be deleted', async () => {
    const a = await addSlide(db(), {
      image_url: 'a',
      r2_key: 'homepage-slides/a.png',
      caption: null,
    });
    expect(await deleteSlide(db(), a.id)).toMatchObject({ r2_key: 'homepage-slides/a.png' });
    expect(await deleteSlide(db(), a.id)).toBeNull();
  });

  it('parses captions', () => {
    expect(parseCaption('  hi  ')).toBe('hi');
    expect(parseCaption('   ')).toBeNull();
    expect(parseCaption(undefined)).toBeNull();
    expect(() => parseCaption('x'.repeat(121))).toThrow('caption too long');
  });
});

describe('homepage slide routes', () => {
  beforeEach(async () => {
    await reset();
    for (const key of await r2Keys()) await env.SUBMISSIONS_BUCKET.delete(key);
    await caches.default.delete(new Request('https://homepage-slides.internal/v1'));
  });

  it('lists visible slides publicly, cached for a minute', async () => {
    const res = await req('/clan/homepage-slides');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toContain('max-age=60');
    const body = await res.json();
    expect(body.slides).toHaveLength(14);
    expect(Object.keys(body.slides[0]).sort()).toEqual(['caption', 'id', 'imageUrl', 'image_url']);
  });

  it('refuses the staff list without login or without both rank and team', async () => {
    expect((await req('/clan/homepage-slides/all')).status).toBe(401);
    for (const who of ['brigNoTeam', 'marshalNoTeam', 'staffOnTeam']) {
      expect((await req('/clan/homepage-slides/all', who)).status, who).toBe(403);
      expect((await upload(who, png())).status, who).toBe(403);
    }
    expect((await req('/clan/homepage-slides/all', 'editor')).status).toBe(200);
    expect((await req('/clan/homepage-slides/all', 'editorByRole')).status).toBe(200);
  });

  it('uploads to R2 and appends; rejects big or wrong-type files before storing', async () => {
    await req('/clan/homepage-slides');
    const res = await upload('editor', png(), ' New shot ');
    expect(res.status).toBe(201);
    const { slide } = await res.json();
    expect(slide).toMatchObject({ caption: 'New shot', position: 14, hidden: false });
    expect(slide.r2_key).toMatch(/^homepage-slides\/[0-9a-f-]{36}\.png$/);
    // Served through the API (staging storage has no public address), cached for a year.
    const name = slide.r2_key.slice('homepage-slides/'.length);
    expect(slide.imageUrl).toBe(`https://api.example.com/media/${slide.r2_key}`);
    const stored = await db()
      .prepare('SELECT image_url FROM homepage_slides WHERE id = ?')
      .bind(slide.id)
      .first();
    expect(stored.image_url).toBe(slide.r2_key);
    const viaMedia = await req(`/media/${slide.r2_key}`);
    expect(viaMedia.status).toBe(200);
    await viaMedia.arrayBuffer();
    const served = await req(`/clan/homepage-slides/file/${name}`);
    expect(served.status).toBe(200);
    expect(served.headers.get('Content-Type')).toBe('image/png');
    expect(served.headers.get('Cache-Control')).toContain('immutable');
    expect((await served.arrayBuffer()).byteLength).toBe(64);
    expect((await req('/clan/homepage-slides/file/nope.png')).status).toBe(404);
    expect((await req('/clan/homepage-slides/file/..%2Fsecret.png')).status).toBe(404);
    expect(await r2Keys()).toEqual([slide.r2_key]);

    expect((await upload('editor', png(10 * 1024 * 1024 + 1))).status).toBe(400);
    expect(
      (await upload('editor', new File([new Uint8Array(8)], 'a.gif', { type: 'image/gif' })))
        .status,
    ).toBe(400);
    expect((await upload('editor', png(), 'x'.repeat(121))).status).toBe(400);
    expect(await r2Keys()).toHaveLength(1);
  });

  it('edits, reorders and removes; the public list follows', async () => {
    await req('/clan/homepage-slides');
    const { slide } = await (await upload('editor', png(), 'Mine')).json();
    const all = async () =>
      (await (await req('/clan/homepage-slides/all', 'editor')).json()).slides;
    const publicIds = async () =>
      (await (await req('/clan/homepage-slides')).json()).slides.map((s) => s.id);

    const patched = await req(`/clan/homepage-slides/${slide.id}`, 'editor', 'PATCH', {
      caption: 'Edited',
      hidden: true,
    });
    expect(await patched.json()).toMatchObject({ slide: { caption: 'Edited', hidden: true } });
    expect(await publicIds()).not.toContain(slide.id);
    expect(
      (await req('/clan/homepage-slides/missing', 'editor', 'PATCH', { caption: 'x' })).status,
    ).toBe(404);

    const ids = (await all()).map((s) => s.id);
    expect(
      (await req('/clan/homepage-slides/order', 'editor', 'PUT', { ids: ids.slice(1) })).status,
    ).toBe(400);
    const flipped = [...ids].reverse();
    expect(
      (await req('/clan/homepage-slides/order', 'editor', 'PUT', { ids: flipped })).status,
    ).toBe(200);
    expect((await all()).map((s) => s.id)).toEqual(flipped);

    await req(`/clan/homepage-slides/${slide.id}`, 'editor', 'PATCH', { hidden: false });
    expect((await publicIds())[0]).toBe(slide.id);
    expect((await req(`/clan/homepage-slides/${slide.id}`, 'editor', 'DELETE')).status).toBe(200);
    expect(await r2Keys()).toEqual([]);
    expect(await publicIds()).not.toContain(slide.id);
  });
});
