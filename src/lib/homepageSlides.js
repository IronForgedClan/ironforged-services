/**
 * Homepage slider photos (homepage_slides), managed by events team brigadier+ staff, plus the seed
 * of the photos the site shipped with. Used by routes/homepageSlides.js and the clan router.
 */

const SEED_FLAG = 'homepage_slides.seeded';
const CAPTION_MAX = 120;

/** The photos the site shipped with (ironforged-pages public/clan-slideshow), in their original order. */
const HOMEPAGE_SEED = [
  { file: '3year_annivsary', caption: 'Three year anniversary' },
  { file: 'Toa_thursdays', caption: 'Tombs of Amascut Thursdays' },
  { file: 'guardians', caption: 'Guardians of the Rift' },
  { file: 'olm burn', caption: 'Olm goes down' },
  { file: 'nexims', caption: 'Nex, ironmen only' },
  { file: 'cow_boss', caption: 'The cow boss' },
  { file: 'partay', caption: 'Drop party' },
  { file: 'scurrius_waiting', caption: 'Waiting on Scurrius' },
  { file: 'mixers', caption: 'Mixers night' },
  { file: 'brimmmmm_rope', caption: 'Brimhaven' },
  { file: 'hueyyy', caption: 'Hueycoatl' },
  { file: 'boxers', caption: 'Boxing' },
  { file: 'Bearrrrr', caption: 'Callisto' },
  { file: 'karbambam', caption: 'Karambwans' },
];

const COLS = 'id, image_url, r2_key, caption, position, hidden';
const toSlide = (r) => (r ? { ...r, hidden: Boolean(r.hidden) } : null);
const getSlide = async (db, id) =>
  toSlide(await db.prepare(`SELECT ${COLS} FROM homepage_slides WHERE id = ?`).bind(id).first());

/**
 * Inserts the built-in photos the first time only, so an emptied list stays empty. Claiming the flag first
 * (INSERT OR IGNORE) makes exactly one of several racing first requests do the seeding.
 */
export async function ensureHomepageSeed(db) {
  const claim = await db
    .prepare(
      'INSERT OR IGNORE INTO clan_app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
    )
    .bind(SEED_FLAG, '1')
    .run();
  if (!claim.meta?.changes) return;
  const insert = db.prepare(
    `INSERT INTO homepage_slides (id, image_url, r2_key, caption, position, hidden, created_by, created_at, updated_at)
     VALUES (?, ?, NULL, ?, ?, 0, 'seed', datetime('now'), datetime('now'))`,
  );
  await db.batch(
    HOMEPAGE_SEED.map((s, i) =>
      insert.bind(
        crypto.randomUUID(),
        `/clan-slideshow/${encodeURIComponent(s.file)}.webp`,
        s.caption,
        i,
      ),
    ),
  );
}

/** @returns Slides ordered by position; hidden ones only when `includeHidden`. */
export async function listSlides(db, { includeHidden = false } = {}) {
  const where = includeHidden ? '' : 'WHERE hidden = 0';
  const { results } = await db
    .prepare(`SELECT ${COLS} FROM homepage_slides ${where} ORDER BY position, created_at`)
    .all();
  return results.map(toSlide);
}

/** Appends a photo at the end of the slider. */
export async function addSlide(
  db,
  { image_url, r2_key = null, caption = null, created_by = null },
) {
  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO homepage_slides (id, image_url, r2_key, caption, position, hidden, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(position), -1) + 1 FROM homepage_slides), 0, ?, datetime('now'), datetime('now'))`,
    )
    .bind(id, image_url, r2_key, caption, created_by)
    .run();
  return getSlide(db, id);
}

/** Updates caption and/or hidden. @returns The updated slide, or null when it doesn't exist. */
export async function updateSlide(db, id, { caption, hidden } = {}) {
  const sets = [];
  const args = [];
  if (caption !== undefined) sets.push('caption = ?') && args.push(caption);
  if (hidden !== undefined) sets.push('hidden = ?') && args.push(hidden ? 1 : 0);
  if (sets.length) {
    await db
      .prepare(
        `UPDATE homepage_slides SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`,
      )
      .bind(...args, id)
      .run();
  }
  return getSlide(db, id);
}

/** Applies a full new order. @returns false (nothing changed) unless `ids` is exactly the current set. */
export async function reorderSlides(db, ids) {
  const current = (await listSlides(db, { includeHidden: true })).map((s) => s.id);
  const wanted = new Set(ids);
  if (!Array.isArray(ids) || wanted.size !== ids.length || ids.length !== current.length)
    return false;
  if (!current.every((id) => wanted.has(id))) return false;
  const stmt = db.prepare(
    "UPDATE homepage_slides SET position = ?, updated_at = datetime('now') WHERE id = ?",
  );
  await db.batch(ids.map((id, i) => stmt.bind(i, id)));
  return true;
}

/** Removes a photo. @returns The removed row (so the caller can delete its R2 object), or null. */
export async function deleteSlide(db, id) {
  const slide = await getSlide(db, id);
  if (slide) await db.prepare('DELETE FROM homepage_slides WHERE id = ?').bind(id).run();
  return slide;
}

/** @returns A trimmed caption, or null when blank. @throws When longer than CAPTION_MAX. */
export function parseCaption(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return null;
  if (text.length > CAPTION_MAX) throw new Error('caption too long');
  return text;
}
