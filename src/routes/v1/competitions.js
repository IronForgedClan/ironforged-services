/** GET /v1/competitions/current and /v1/forge-heat: cached WOM BOTW/SOTW and the latest Forge Heat reading. */

import { readLatestForgeHeat } from '../../lib/forgeHeatSync.js';
import { V1Error } from '../../lib/v1.js';
import { json } from '../../utils/response.js';
import { getBotwSotw } from '../osrs.js';
import { registerV1Route } from './index.js';

const TOP = 10;

/** @param {any} c - WOM competition (detail form carries participations). */
const shapeCompetition = (c) => ({
  id: c.id,
  title: c.title,
  metric: c.metric,
  type: c.type,
  startsAt: c.startsAt,
  endsAt: c.endsAt,
  participantCount: c.participantCount ?? c.participations?.length ?? 0,
  top: (c.participations ?? [])
    .map((p) => ({
      rsn: p.player?.displayName ?? p.player?.username,
      gained: p.progress?.gained ?? 0,
    }))
    .sort((a, b) => b.gained - a.gained)
    .slice(0, TOP),
});

registerV1Route({
  path: /^\/v1\/competitions\/current$/,
  scope: 'competitions:read',
  handler: async ({ env }) => {
    const { data } = await getBotwSotw(env);
    return json({ botw: data.botw.map(shapeCompetition), sotw: data.sotw.map(shapeCompetition) });
  },
});

registerV1Route({
  path: /^\/v1\/forge-heat$/,
  scope: 'competitions:read',
  handler: async ({ env }) => {
    const heat = await readLatestForgeHeat(env.EVENT_TRACK_DB);
    if (!heat) throw new V1Error('not_found', 'No Forge Heat reading yet', 404);
    // Allow-list: sparks name members' activities (that feed is /v1/activity's job), and a new
    // member-bearing field must not leak by default.
    const { heat: value, stage, updatedAt, stale, components, inputs, history } = heat;
    return json({ heat: value, stage, updatedAt, stale, components, inputs, history });
  },
});
