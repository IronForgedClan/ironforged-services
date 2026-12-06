/**
 * Maps an Iron Forged `/score/{rsn}/breakdown` payload into the profile `points` shape.
 * Called by routes/clan/profile.js.
 */

/** Wave / endurance ids (WOM-style) used to categorize IF boss rows. */
const WAVE_METRIC_IDS = new Set(['sol_heredit', 'tzkal_zuk', 'tztok_jad']);

/** Minigame ids (WOM-style) used to categorize IF boss rows. */
const MINIGAME_METRIC_IDS = new Set([
  'guardians_of_the_rift',
  'tempoross',
  'wintertodt',
  'zalcano',
]);

/**
 * Known IF display-name → WOM / profile metric key aliases.
 * @type {Record<string, string>}
 */
const METRIC_KEY_ALIASES = {
  runecraft: 'runecrafting',
  rifts_closed: 'guardians_of_the_rift',
  tombs_of_amascut_expert_mode: 'tombs_of_amascut_expert',
  nightmare: 'the_nightmare',
  phosanis_nightmare: 'phosanis_nightmare',
  royal_titans: 'the_royal_titans',
  fractured_archive: 'the_fractured_archive',
};

/**
 * Normalize an IF activity/skill label to a WOM-style snake_case metric key.
 *
 * @param {unknown} name
 * @returns {string}
 */
function toIronforgedMetricKey(name) {
  const key = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/['']/g, '')
    .replace(/[:]/g, ' ')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
  return METRIC_KEY_ALIASES[key] || key;
}

/**
 * Resolve clue tier key (beginner/easy/…) from an IF clue row.
 *
 * @param {{ name?: string, display_name?: string|null }} row
 * @returns {string}
 */
function toClueTierKey(row) {
  const fromDisplay = String(row?.display_name || '')
    .trim()
    .toLowerCase();
  if (['beginner', 'easy', 'medium', 'hard', 'elite', 'master'].includes(fromDisplay)) {
    return fromDisplay;
  }
  const key = toIronforgedMetricKey(row?.name);
  for (const tier of ['beginner', 'easy', 'medium', 'hard', 'elite', 'master']) {
    if (key.includes(tier)) return tier;
  }
  return key;
}

/**
 * Map mirrored Iron Forged `/score/{rsn}/breakdown` payload into the profile `points` shape
 * (profile `points` payload shape).
 *
 * Uses IF-computed `points` / KC / XP / level directly — no local re-scoring.
 *
 * @param {any} breakdownData - Parsed breakdown JSON (`ironforged_score_breakdowns.breakdown_json`)
 * @returns {{total: number, breakdown: {skills: number, bosses: number, clues: number},
 *   details: {skills: object, bosses: object, clues: object}} | null}
 */
export function mapIronforgedBreakdownToPoints(breakdownData) {
  if (!breakdownData || typeof breakdownData !== 'object') return null;

  const skillsArr = Array.isArray(breakdownData.skills) ? breakdownData.skills : [];
  const cluesArr = Array.isArray(breakdownData.clues) ? breakdownData.clues : [];
  const raidsArr = Array.isArray(breakdownData.raids) ? breakdownData.raids : [];
  const bossesArr = Array.isArray(breakdownData.bosses) ? breakdownData.bosses : [];

  if (!skillsArr.length && !cluesArr.length && !raidsArr.length && !bossesArr.length) {
    return null;
  }

  const details = { skills: {}, bosses: {}, clues: {} };
  const breakdown = { skills: 0, bosses: 0, clues: 0 };

  for (const row of skillsArr) {
    const key = toIronforgedMetricKey(row?.name || row?.emoji_key);
    if (!key || key === 'overall') continue;
    const xp = Number(row?.xp) > 0 ? Number(row.xp) : 0;
    const level = Number(row?.level) > 0 ? Number(row.level) : 1;
    const points = Number(row?.points) || 0;
    details.skills[key] = { xp, level, points: Math.round(points * 100) / 100 };
    breakdown.skills += points;
  }

  for (const row of cluesArr) {
    const tier = toClueTierKey(row);
    if (!tier) continue;
    const count = Number(row?.kc) > 0 ? Number(row.kc) : 0;
    const points = Number(row?.points) || 0;
    details.clues[tier] = { count, points: Math.round(points * 100) / 100 };
    breakdown.clues += points;
  }

  /**
   * @param {any[]} rows
   * @param {'raids'|'bosses'} source
   */
  const ingestBossRows = (rows, source) => {
    for (const row of rows) {
      const key = toIronforgedMetricKey(row?.name || row?.emoji_key);
      if (!key || key === 'raids' || key === 'default') continue;
      const kills = Number(row?.kc) > 0 ? Number(row.kc) : 0;
      const points = Number(row?.points) || 0;
      let category = 'bosses';
      if (source === 'raids') category = 'raids';
      else if (WAVE_METRIC_IDS.has(key)) category = 'waves';
      else if (MINIGAME_METRIC_IDS.has(key)) category = 'minigames';

      const prev = details.bosses[key];
      if (prev && points < (prev.points || 0)) continue;
      if (prev) breakdown.bosses -= Number(prev.points) || 0;
      details.bosses[key] = {
        kills,
        points: Math.round(points * 100) / 100,
        category,
      };
      breakdown.bosses += points;
    }
  };

  ingestBossRows(raidsArr, 'raids');
  ingestBossRows(bossesArr, 'bosses');

  const summed = breakdown.skills + breakdown.bosses + breakdown.clues;
  const reportedTotal = Number(breakdownData.total_points);
  const total = Number.isFinite(reportedTotal) ? reportedTotal : summed;

  return {
    total: Math.floor(total),
    breakdown: {
      skills: Math.round(breakdown.skills * 100) / 100,
      bosses: Math.round(breakdown.bosses * 100) / 100,
      clues: Math.round(breakdown.clues * 100) / 100,
    },
    details,
  };
}
