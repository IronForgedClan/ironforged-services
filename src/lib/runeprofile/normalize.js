/**
 * RuneProfile payload helpers (timestamps, combat level, clog, activity labels).
 */

/** All live activity type keys (OpenAPI lists 8; two more are returned in production). */
export const ACTIVITY_TYPES = [
  'level_up',
  'new_item_obtained',
  'achievement_diary_tier_completed',
  'combat_achievement_tier_completed',
  'combat_achievement_tier_reached',
  'combat_achievement_task_completed',
  'quest_completed',
  'maxed',
  'xp_milestone',
  'valuable_drop',
];

/** Undocumented-but-stable CDN helpers from the RuneProfile site. */
export const RUNEPROFILE_ITEM_CDN = 'https://cdn.runeprofile.com/item';
export const RUNEPROFILE_OG_BASE = 'https://runeprofile.com/og';

/**
 * Parse RuneProfile timestamps ("2026-08-10 04:17:32.742316") as UTC.
 *
 * @param {string|null|undefined} value
 * @returns {Date|null}
 */
export function parseTimestamp(value) {
  if (!value) return null;
  const raw = String(value).trim();
  const iso =
    raw
      .replace(' ', 'T')
      .replace(/(\.\d{3})\d+$/, '$1') + (/[Z+]|-\d{2}:\d{2}$/.test(raw) ? '' : 'Z');
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Collection-log items use quantity === 0 for "not obtained" (no boolean).
 *
 * @param {{ quantity?: number }|null|undefined} item
 */
export function isObtained(item) {
  return Number(item?.quantity || 0) > 0;
}

/**
 * Derive combat level from a skills array (panel-order skill objects with `name` + `level`).
 *
 * @param {Array<{ name?: string, level?: number }>} skills
 * @returns {number}
 */
export function combatLevel(skills) {
  const list = Array.isArray(skills) ? skills : [];
  const levelOf = (name) => {
    const row = list.find((s) => String(s?.name || '').toLowerCase() === name.toLowerCase());
    return Number(row?.level) || 1;
  };
  const base =
    0.25 * (levelOf('Defence') + levelOf('Hitpoints') + Math.floor(levelOf('Prayer') / 2));
  const melee = 0.325 * (levelOf('Attack') + levelOf('Strength'));
  const range = 0.325 * Math.floor(levelOf('Ranged') * 1.5);
  const mage = 0.325 * Math.floor(levelOf('Magic') * 1.5);
  return Math.floor(base + Math.max(melee, range, mage));
}

/**
 * Human-readable activity line. Prefer `enriched.*`, fall back to raw ids.
 *
 * @param {Record<string, any>} activity
 * @returns {string}
 */
export function describeActivity(activity) {
  if (!activity || typeof activity !== 'object') return 'unknown';
  const enriched = activity.enriched && typeof activity.enriched === 'object' ? activity.enriched : {};
  const data = activity.data && typeof activity.data === 'object' ? activity.data : {};
  const diaryTiers = ['Easy', 'Medium', 'Hard', 'Elite'];

  switch (activity.type) {
    case 'level_up':
      return `${data.name || 'Skill'} level ${data.level ?? '?'}`;
    case 'xp_milestone':
      return `${data.name || 'Skill'} — ${Number(data.xp || 0).toLocaleString('en-US')} xp`;
    case 'new_item_obtained':
      return `Unlocked ${enriched.itemName || `item #${data.itemId}`}`;
    case 'valuable_drop':
      return `${enriched.itemName || `item #${data.itemId}`} (${Number(data.value || 0).toLocaleString('en-US')} gp)`;
    case 'quest_completed':
      return `Completed ${enriched.questName || `quest #${data.questId}`}`;
    case 'combat_achievement_task_completed':
      return `${enriched.taskName || `task #${data.taskIndex}`}${
        enriched.tierName ? ` (${enriched.tierName})` : ''
      }`;
    case 'combat_achievement_tier_completed':
    case 'combat_achievement_tier_reached':
      return `${enriched.tierName || `tier #${data.tierId}`} combat achievements`;
    case 'achievement_diary_tier_completed':
      return `${enriched.areaName || `area #${data.areaId}`} — ${
        diaryTiers[Number(data.tier)] || data.tier
      }`;
    case 'maxed':
      return 'Maxed!';
    default:
      return String(activity.type || 'unknown').replace(/_/g, ' ');
  }
}

/**
 * Stable synthetic id for activity dedupe (feeds have no native id).
 *
 * @param {Record<string, any>} activity
 */
export function activityId(activity) {
  const username = activity?.account?.username || '';
  return `${username}|${activity?.type || ''}|${activity?.createdAt || ''}|${JSON.stringify(activity?.data || {})}`;
}

/**
 * Item icon URL when the activity references an item id.
 *
 * @param {Record<string, any>} activity
 * @returns {string|null}
 */
export function activityItemIconUrl(activity) {
  const itemId = Number(activity?.data?.itemId);
  if (!Number.isFinite(itemId) || itemId <= 0) return null;
  return `${RUNEPROFILE_ITEM_CDN}/${Math.floor(itemId)}.png`;
}

/**
 * Enrich a raw account/clan activity for UI consumption.
 *
 * @param {Record<string, any>} activity
 * @returns {Record<string, any>}
 */
export function enrichActivity(activity) {
  const username = activity?.account?.username || null;
  const itemId = Number(activity?.data?.itemId);
  const itemName =
    activity?.enriched?.itemName ||
    (Number.isFinite(itemId) && itemId > 0 ? `item #${Math.floor(itemId)}` : null);

  return {
    ...activity,
    id: activityId(activity),
    description: describeActivity(activity),
    createdAtMs: parseTimestamp(activity?.createdAt)?.getTime() ?? null,
    itemId: Number.isFinite(itemId) && itemId > 0 ? Math.floor(itemId) : null,
    itemName,
    itemIconUrl: activityItemIconUrl(activity),
    itemWikiUrl: itemName
      ? `https://oldschool.runescape.wiki/w/${encodeURIComponent(String(itemName).replace(/ /g, '_'))}`
      : null,
    accountUsername: username,
    accountProfileUrl: username
      ? `https://www.runeprofile.com/${encodeURIComponent(username)}`
      : null,
    accountOgImageUrl: username
      ? `${RUNEPROFILE_OG_BASE}/${encodeURIComponent(username)}.png`
      : null,
  };
}
