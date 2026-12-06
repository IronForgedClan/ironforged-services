/**
 * Discord id → host name map for sesh-calendar-worker (routes/sesh.js, routes/internal.js). Later
 * layers overwrite earlier ones so a real RSN beats a Discord display name or a curated nickname;
 * Discord ids are never stored as values.
 */

/**
 * Writes a non-empty name into the map for a Discord snowflake.
 *
 * @param {Record<string, string>} map
 * @param {unknown} discordId
 * @param {unknown} name
 */
export function applyAuthorName(map, discordId, name) {
  const id = String(discordId || '').trim();
  const value = String(name || '').trim();
  if (!id || !value) return;
  map[id] = value;
}

/**
 * Assembles the author map from auth users, clan roster, Iron Forged nicknames,
 * and optional curated overrides.
 *
 * Priority (highest last): Discord username/global_name → curated override →
 * users.rsn → clan_members.rsn → ironforged_members.nickname.
 *
 * @param {object} sources
 * @param {Array<{ discord_id?: string, username?: string, global_name?: string, rsn?: string }>} [sources.users]
 * @param {Array<{ discord_id?: string, rsn?: string }>} [sources.clanMembers]
 * @param {Array<{ discord_id?: string, nickname?: string }>} [sources.ironforgedMembers]
 * @param {Array<{ discord_id?: string, display_name?: string }>} [sources.overrides]
 * @returns {Record<string, string>}
 */
export function buildSeshAuthorMap({
  users = [],
  clanMembers = [],
  ironforgedMembers = [],
  overrides = [],
} = {}) {
  const map = {};

  for (const user of users) {
    applyAuthorName(map, user?.discord_id, user?.global_name || user?.username);
  }

  for (const row of overrides) {
    applyAuthorName(map, row?.discord_id, row?.display_name);
  }

  for (const user of users) {
    applyAuthorName(map, user?.discord_id, user?.rsn);
  }

  for (const member of clanMembers) {
    applyAuthorName(map, member?.discord_id, member?.rsn);
  }

  for (const member of ironforgedMembers) {
    applyAuthorName(map, member?.discord_id, member?.nickname);
  }

  return map;
}

/**
 * Dedupes and trims Discord snowflakes for a targeted host lookup.
 *
 * @param {unknown} values
 * @returns {string[]}
 */
export function normalizeSeshDiscordIds(values) {
  const ids = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const id = String(value || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * Looks up host names for specific Discord IDs in the cached D1 tables.
 * Iron Forged nickname wins, then clan RSN, then users.rsn / Discord name.
 *
 * @param {object} env
 * @param {unknown} discordIds
 * @returns {Promise<Record<string, string>>}
 */
export async function lookupSeshHostsFromCache(env, discordIds) {
  const ids = normalizeSeshDiscordIds(discordIds);
  if (ids.length === 0) return {};

  const placeholders = ids.map(() => '?').join(', ');
  let users = [];
  let clanMembers = [];
  let ironforgedMembers = [];
  let overrides = [];

  try {
    const usersResult = await env.AUTH_DB.prepare(
      `SELECT discord_id, username, global_name, rsn FROM users WHERE discord_id IN (${placeholders})`,
    )
      .bind(...ids)
      .all();
    users = usersResult.results || [];
  } catch (usersError) {
    console.warn(`sesh-hosts: users lookup failed: ${String(usersError).slice(0, 200)}`);
  }

  try {
    const clanResult = await env.EVENT_TRACK_DB.prepare(
      `SELECT discord_id, rsn FROM clan_members WHERE discord_id IN (${placeholders})`,
    )
      .bind(...ids)
      .all();
    clanMembers = clanResult.results || [];
  } catch (clanError) {
    console.warn(`sesh-hosts: clan_members lookup failed: ${String(clanError).slice(0, 200)}`);
  }

  try {
    const ifResult = await env.EVENT_TRACK_DB.prepare(
      `SELECT discord_id, nickname FROM ironforged_members WHERE discord_id IN (${placeholders})`,
    )
      .bind(...ids)
      .all();
    ironforgedMembers = ifResult.results || [];
  } catch (ifError) {
    console.warn(`sesh-hosts: ironforged_members lookup failed: ${String(ifError).slice(0, 200)}`);
  }

  try {
    const overrideResult = await env.EVENT_TRACK_DB.prepare(
      `SELECT discord_id, display_name FROM sesh_author_map WHERE discord_id IN (${placeholders})`,
    )
      .bind(...ids)
      .all();
    overrides = overrideResult.results || [];
  } catch (overrideError) {
    console.warn(`sesh-hosts: override lookup failed: ${String(overrideError).slice(0, 200)}`);
  }

  return buildSeshAuthorMap({
    users,
    clanMembers,
    ironforgedMembers,
    overrides,
  });
}
