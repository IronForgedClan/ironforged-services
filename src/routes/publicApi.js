/**
 * The public plugin API: the whole surface on the api.<SITE_DOMAIN> host (publicApiHost.js), and
 * /plugins/* on the gateway host too. Called by the RuneLite plugin.
 * - GET /, /health, /plugins, /plugins/events, /plugins/competitions, /plugins/seasonal, /plugins/seasonal/teams, /plugins/seasonal/view: public
 * - POST /plugins/seasonal/drops: the event passphrase, or a session with a linked RSN (lib/pluginSeasonal.js)
 */

import { json, error } from '../utils/response.js';
import { APP_VERSION } from '../version.js';
import { getPluginEventsFeed } from '../lib/pluginEvents.js';
import { getPluginCompetitions } from '../lib/pluginCompetitions.js';
import { getPublicSeasonalSnapshot, handlePluginSeasonalSubmit } from '../lib/pluginSeasonal.js';
import { getPluginTeamsResponse, resolveRosterEventId } from '../lib/seasonalTeams.js';
import { siteHosts } from '../lib/siteDomain.js';
import { buildPluginSeasonalView } from '../lib/pluginSeasonalView.js';

const CACHE_HEADERS = {
  'Cache-Control': 'public, max-age=60',
};

/**
 * @param {Request} request
 * @param {object} env
 * @param {URL} url
 * @param {ExecutionContext} [ctx]
 * @returns {Promise<Response|null>}
 */
export async function handlePublicApiRoutes(request, env, url, ctx) {
  const { method } = request;
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (method === 'GET' && path === '/') {
    return json(
      {
        name: 'Iron Forged API',
        version: APP_VERSION,
        description: 'Public API for Iron Forged clan tools and plugins.',
        endpoints: {
          health: 'GET /health',
          plugins: 'GET /plugins',
          events: 'GET /plugins/events',
          competitions: 'GET /plugins/competitions',
          seasonal: 'GET /plugins/seasonal',
          seasonal_teams: 'GET /plugins/seasonal/teams',
          seasonal_view: 'GET /plugins/seasonal/view',
          seasonal_drops: 'POST /plugins/seasonal/drops',
        },
      },
      200,
      CACHE_HEADERS,
    );
  }

  if (method === 'GET' && path === '/health') {
    return json({
      status: 'healthy',
      service: 'ironforged-api',
      version: APP_VERSION,
      timestamp: new Date().toISOString(),
    });
  }

  if (method === 'GET' && path === '/plugins') {
    return json(
      {
        name: 'Iron Forged Plugins API',
        version: APP_VERSION,
        endpoints: {
          events: {
            path: 'GET /plugins/events',
            description: 'Clan event schedule as stable JSON for RuneLite and other clients.',
          },
          competitions: {
            path: 'GET /plugins/competitions',
            description:
              'Active Boss/Skill of the Day/Week competitions from the clan WOM group, with standings. Refreshed at most every 15 minutes; { disabled: true } when switched off.',
          },
          seasonal: {
            path: 'GET /plugins/seasonal',
            description:
              'Drop catalog for plugin UIs. Each row includes item_id / itemId for icons. Submissions stay open while the catalog is non-empty.',
          },
          seasonal_teams: {
            path: 'GET /plugins/seasonal/teams',
            description:
              'Staff-assigned team roster for the active seasonal event. Optional ?event_id=. Max 10 teams; an empty teams array means none configured, and the plugin clears its stored roster.',
          },
          seasonal_view: {
            path: 'GET /plugins/seasonal/view',
            description:
              'The current seasonal event as display pieces for the plugin (Delve: your team board). ?rsn=<name>; event is null when none is public.',
          },
          seasonal_drops: {
            path: 'POST /plugins/seasonal/drops',
            description:
              'Submit a notable drop to the staff inbox (screenshot + boss/item). Auth: Seasonal Event Passphrase or Discord Bearer token.',
          },
        },
      },
      200,
      CACHE_HEADERS,
    );
  }

  if (method === 'GET' && path === '/plugins/events') {
    try {
      const { data, source } = await getPluginEventsFeed(env);
      return json({ ...data, cache: source }, 200, CACHE_HEADERS);
    } catch (err) {
      return error(`Events feed unavailable: ${String(err?.message || err).slice(0, 200)}`, 502);
    }
  }

  if (method === 'GET' && path === '/plugins/competitions') {
    try {
      return json(await getPluginCompetitions(env), 200, CACHE_HEADERS);
    } catch (err) {
      return error(`Competitions unavailable: ${String(err?.message || err).slice(0, 200)}`, 502);
    }
  }

  if (method === 'GET' && path === '/plugins/seasonal') {
    try {
      const snapshot = await getPublicSeasonalSnapshot(env);
      return json(snapshot, 200, CACHE_HEADERS);
    } catch (err) {
      return error(
        `Seasonal catalog unavailable: ${String(err?.message || err).slice(0, 200)}`,
        502,
      );
    }
  }

  if (method === 'GET' && path === '/plugins/seasonal/teams') {
    try {
      // The event id is the key: a plugin gets the roster only when it names the current event
      // (players type it into the plugin). Anything else gets an empty roster, which the plugin
      // shows as "no teams", so a locked or unannounced season leaks nothing.
      const { eventId: current } = await resolveRosterEventId(env);
      const asked = String(url.searchParams.get('event_id') || '')
        .trim()
        .toLowerCase();
      if (!current || !asked || asked !== String(current).toLowerCase()) {
        return json({ ok: true, teams: [] }, 200, CACHE_HEADERS);
      }
      const result = await getPluginTeamsResponse(env, current);
      return json(result.body, result.status, result.status === 200 ? CACHE_HEADERS : {});
    } catch (err) {
      return error(`Team roster unavailable: ${String(err?.message || err).slice(0, 200)}`, 502);
    }
  }

  if (method === 'GET' && path === '/plugins/seasonal/view') {
    try {
      const hosts = siteHosts(env);
      const webUrl = `https://${url.hostname.startsWith('dev-api.') ? hosts.devSite : hosts.site}/seasonal-event`;
      const body = await buildPluginSeasonalView(env, (url.searchParams.get('rsn') || '').trim(), {
        nowMs: Date.now(),
        webUrl,
      });
      return json(body, 200, CACHE_HEADERS);
    } catch (err) {
      return error(`Seasonal view unavailable: ${String(err?.message || err).slice(0, 200)}`, 502);
    }
  }

  if (method === 'POST' && path === '/plugins/seasonal/drops') {
    const result = await handlePluginSeasonalSubmit(request, env, ctx);
    return json(result.body, result.status);
  }

  if (method !== 'GET' && method !== 'POST') {
    return error('Method not allowed', 405);
  }

  return null;
}
