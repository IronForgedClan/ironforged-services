/**
 * OSRS experience table maths (level from XP, progress to the next level), used by the Clan
 * Skills XP race (lib/clanXpRace.js).
 * Experience(L) = floor(1/4 * sum_{l=1}^{L-1} floor(l + 300 * 2^(l/7))); see https://oldschool.runescape.wiki/w/Experience
 */

/** XP required to reach level 99 in a skill. */
export const XP_FOR_99 = 13_034_431;

/** Hard cap for experience in a single skill. */
const XP_CAP = 200_000_000;

/** Highest virtual level we resolve (wiki table through 126 / max XP). */
const MAX_VIRTUAL_LEVEL = 126;

/** Precomputed cumulative XP thresholds: index = level, value = XP required to reach that level. */
const XP_THRESHOLDS = (() => {
  const thresholds = new Array(MAX_VIRTUAL_LEVEL + 1);
  thresholds[1] = 0;
  let points = 0;
  for (let level = 2; level <= MAX_VIRTUAL_LEVEL; level += 1) {
    const prev = level - 1;
    points += Math.floor(prev + 300 * Math.pow(2, prev / 7));
    thresholds[level] = Math.min(XP_CAP, Math.floor(points / 4));
  }
  return thresholds;
})();

/**
 * Cumulative experience required to reach a given level.
 *
 * @param {number} level Target level (1–126).
 * @returns {number} XP threshold (0 for level 1).
 */
function xpForLevel(level) {
  const lvl = Math.floor(Number(level));
  if (!Number.isFinite(lvl) || lvl <= 1) return 0;
  if (lvl >= MAX_VIRTUAL_LEVEL) return XP_CAP;
  return XP_THRESHOLDS[lvl] ?? XP_CAP;
}

/**
 * Resolves the (virtual) level for a given XP total.
 *
 * @param {number} xp Experience points.
 * @returns {number} Level from 1 to 126.
 */
export function levelFromXp(xp) {
  const value = Math.max(0, Math.floor(Number(xp) || 0));
  if (value >= XP_CAP) return MAX_VIRTUAL_LEVEL;
  // Binary search thresholds.
  let low = 1;
  let high = MAX_VIRTUAL_LEVEL;
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    if (XP_THRESHOLDS[mid] <= value) low = mid;
    else high = mid - 1;
  }
  return low;
}

/**
 * Progress toward the next level as a 0–1 fraction.
 *
 * @param {number} xp Current experience.
 * @returns {{ level: number, virtualLevel: number, progress01: number, xpIntoLevel: number, xpForNext: number }}
 */
export function progressToNextLevel(xp) {
  const value = Math.max(0, Math.floor(Number(xp) || 0));
  const virtualLevel = levelFromXp(value);
  const level = Math.min(99, virtualLevel);
  if (virtualLevel >= MAX_VIRTUAL_LEVEL || value >= XP_CAP) {
    return {
      level,
      virtualLevel: MAX_VIRTUAL_LEVEL,
      progress01: 1,
      xpIntoLevel: 0,
      xpForNext: 0,
    };
  }
  const curThreshold = xpForLevel(virtualLevel);
  const nextThreshold = xpForLevel(virtualLevel + 1);
  const span = Math.max(1, nextThreshold - curThreshold);
  const xpIntoLevel = value - curThreshold;
  const progress01 = Math.min(1, Math.max(0, xpIntoLevel / span));
  return {
    level,
    virtualLevel,
    progress01,
    xpIntoLevel,
    xpForNext: nextThreshold - value,
  };
}
