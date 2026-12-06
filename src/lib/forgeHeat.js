/**
 * Forge Heat — a 0-100 score for how active the clan has been over the last
 * seven days, recalculated daily and smoothed so it builds and cools like a
 * forge rather than jumping about.
 *
 * Everything here is pure. Fetching, storage and the HTTP route wrap around
 * computeHeat() so the maths can be tested on its own.
 */

/**
 * Every tunable number lives here. These will be adjusted once there is real
 * data behind them, so nothing below inlines a constant.
 */
export const FORGE_HEAT_CONFIG = {
  windowDays: 7,
  rosterWindowDays: 30,
  minN: 10,
  minNrp: 5,
  /** Hours of EHP+EHB that count as having played at all. */
  participationHours: 1,
  /** Per member, per window, so nobody can carry the meter alone. */
  hoursCap: 40,
  /** A "typical good week" per member. At exactly this, effort lands near 0.63. */
  hoursTarget: 6,
  pointsCap: 20,
  pointsTarget: 5,
  weights: { participation: 0.4, effort: 0.35, achievements: 0.25 },
  /** Share of yesterday kept. This is the cooling. */
  smoothing: 0.6,
  stages: [
    [0, 'Cold iron'],
    [25, 'Smoldering'],
    [55, 'Working heat'],
    [85, 'White hot'],
  ],

  /**
   * RuneProfile activity type -> achievement points.
   *
   * Type names are RuneProfile's own, taken from the list the site already
   * uses (RUNEPROFILE_ACTIVITY_TYPES in ironforged-pages), not guessed.
   * A number scores flat; an object scores by tier, lowercased.
   */
  activityPoints: {
    new_item_obtained: 2,
    quest_completed: 1,
    achievement_diary_tier_completed: { easy: 1, medium: 2, hard: 3, elite: 5 },
    combat_achievement_tier_completed: {
      easy: 1,
      medium: 2,
      hard: 3,
      elite: 5,
      master: 8,
      grandmaster: 12,
    },
    combat_achievement_tier_reached: {
      easy: 1,
      medium: 2,
      hard: 3,
      elite: 5,
      master: 8,
      grandmaster: 12,
    },
    /** Only a 99 counts; every other level-up is worth nothing. */
    level_up: { level99: 5 },
    maxed: 25,
  },
};

const clamp01 = (n) => Math.min(1, Math.max(0, n));

const toMs = (value) => {
  if (value == null) return null;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isNaN(ms) ? null : ms;
};

/** The highest stage whose threshold is at or below the heat. */
export function stageFor(heat, config = FORGE_HEAT_CONFIG) {
  let name = config.stages[0][1];
  for (const [threshold, label] of config.stages) {
    if (heat >= threshold) name = label;
  }
  return name;
}

/**
 * Points for one activity, and whether its type was recognised.
 *
 * @returns {{ points: number, known: boolean }}
 */
export function pointsForActivity(activity, config = FORGE_HEAT_CONFIG) {
  const rule = config.activityPoints[activity?.type];
  if (rule == null) return { points: 0, known: false };
  if (typeof rule === 'number') return { points: rule, known: true };

  // level_up is special: only a 99 scores, and a lower level is still a
  // recognised type rather than something to log as unknown.
  if (activity.type === 'level_up') {
    return { points: Number(activity.level) === 99 ? rule.level99 : 0, known: true };
  }

  const tier = String(activity.tier ?? '').toLowerCase();
  const points = rule[tier];
  return points == null ? { points: 0, known: false } : { points, known: true };
}

/**
 * Compute Forge Heat.
 *
 * @param {object} inputs
 * @param {number|string|Date} inputs.windowStart - Start of the 7-day window.
 * @param {number|string|Date} inputs.windowEnd - End of it.
 * @param {number} inputs.activeMembers - Roster count over the 30-day window, before flooring.
 * @param {number} inputs.runeProfileMembers - How many of those have a RuneProfile, before flooring.
 * @param {Array<object>} inputs.members - `{ rsn, ehp, ehb, firstSeenAt, activities }`.
 * @param {object} [config]
 * @param {number|null} [previousHeat] - Yesterday's heat, or null on a first run.
 */
export function computeHeat(inputs, config = FORGE_HEAT_CONFIG, previousHeat = null) {
  const windowStart = toMs(inputs.windowStart);
  const windowEnd = toMs(inputs.windowEnd);
  const members = inputs.members ?? [];

  const N = Math.max(config.minN, inputs.activeMembers ?? members.length);
  const Nrp = Math.max(config.minNrp, inputs.runeProfileMembers ?? 0);

  let participants = 0;
  let cappedHours = 0;
  let cappedPoints = 0;
  const unknownTypes = new Set();
  const sparks = [];
  const seenActivities = new Set();

  for (const member of members) {
    const hours = (Number(member.ehp) || 0) + (Number(member.ehb) || 0);

    // First sync: a member whose profile first appeared inside the window
    // would otherwise dump their entire history into one day's score.
    const firstSeen = toMs(member.firstSeenAt);
    const freshlySynced = firstSeen != null && windowStart != null && firstSeen >= windowStart;

    let points = 0;
    if (!freshlySynced) {
      for (const activity of member.activities ?? []) {
        const at = toMs(activity.at);
        if (at == null || (windowStart != null && at < windowStart)) continue;
        if (windowEnd != null && at > windowEnd) continue;
        // Dedupe by RuneProfile activity id, in case a run overlaps.
        if (activity.id != null) {
          if (seenActivities.has(activity.id)) continue;
          seenActivities.add(activity.id);
        }

        const { points: scored, known } = pointsForActivity(activity, config);
        if (!known) {
          unknownTypes.add(activity.type ?? 'undefined');
          continue;
        }
        points += scored;
        if (scored > 0) {
          sparks.push({
            rsn: member.rsn,
            label: activity.label ?? activity.type,
            points: scored,
            at: new Date(at).toISOString(),
          });
        }
      }
    }

    if (hours >= config.participationHours || points >= 1) participants += 1;
    cappedHours += Math.min(hours, config.hoursCap);
    cappedPoints += Math.min(points, config.pointsCap);
  }

  const P = clamp01(participants / N);
  const E = 1 - Math.exp(-cappedHours / (N * config.hoursTarget));
  const A = 1 - Math.exp(-cappedPoints / (Nrp * config.pointsTarget));

  const raw =
    100 *
    (config.weights.participation * P +
      config.weights.effort * E +
      config.weights.achievements * A);
  const heat = Math.round(
    previousHeat == null ? raw : config.smoothing * previousHeat + (1 - config.smoothing) * raw,
  );

  sparks.sort((a, b) => new Date(b.at) - new Date(a.at));

  return {
    heat,
    raw,
    stage: stageFor(heat, config),
    components: { participation: P, effort: E, achievements: A },
    inputs: {
      activeMembers: inputs.activeMembers ?? members.length,
      runeProfileMembers: inputs.runeProfileMembers ?? 0,
      participants,
      cappedHours,
      cappedPoints,
    },
    sparks: sparks.slice(0, 20),
    unknownTypes: [...unknownTypes],
  };
}
