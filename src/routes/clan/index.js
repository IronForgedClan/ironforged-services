/**
 * Dispatcher for every /clan/* route, called from src/index.js: answers a cached seasonal
 * visibility read, initialises the schema, then tries each area file in turn. Each lists its guards.
 */

import { error } from '../../utils/response.js';
import { handleDropInboxRoutes } from '../dropInbox.js';
import { handleDelveRoutes } from '../delve.js';
import { handleSeasonalSignupRoutes } from '../seasonalSignups.js';
import { handleHomepageSlideRoutes } from '../homepageSlides.js';
import { handleDropCatalogRoutes } from '../dropCatalog.js';
import {
  SEASONAL_VISIBILITY_PATH,
  seasonalVisibilityCacheKey,
  ensureClanTables,
} from './shared.js';
import { setSheetFetchContext } from './sheets.js';
import { handleSuggestionRoutes } from './suggestions.js';
import { handleMemberRoutes } from './members.js';
import { handleSeasonalAdminRoutes } from './seasonalAdmin.js';
import { handleSeasonalBoardRoutes } from './seasonalBoard.js';
import { handleProfileRoutes } from './profile.js';
import { handleXpRaceRoutes } from './xpRace.js';

/**
 * Clan routes. Returns null when no route here matches.
 * @param {Request} request
 * @param {object} env
 * @param {URL} url
 * @param {{ waitUntil?: (p: Promise<unknown>) => void }} [ctx] Worker execution context, used to keep
 *   background sheet revalidations alive (stale-while-revalidate).
 * @returns {Promise<Response|null>}
 */
export async function handleClanRoutes(request, env, url, ctx) {
  const { method } = request;
  const db = env.EVENT_TRACK_DB;

  // Record the execution context + env so background sheet revalidations can outlive the response
  // and the sheet reader can reach the D1 mirror.
  setSheetFetchContext(ctx, env);

  // The seasonal visibility gate is the hottest public read on this API: the
  // site asks for it on first paint, for every visitor. Answer a cache hit
  // before ensureClanTables, because that DDL pass costs well over a second
  // on a cold isolate and a crowd spreads across many isolates. A miss falls
  // through and takes the normal path below.
  if (method === 'GET' && url.pathname === SEASONAL_VISIBILITY_PATH) {
    const hit = await caches.default.match(seasonalVisibilityCacheKey());
    if (hit) {
      const fromCache = new Response(hit.body, hit);
      fromCache.headers.set('X-Cache', 'hit');
      return fromCache;
    }
  }

  // Once per isolate (see clanTablesReady in shared.js).
  await ensureClanTables(db);

  if (
    url.pathname === '/clan/homepage-slides' ||
    url.pathname.startsWith('/clan/homepage-slides/')
  ) {
    return (await handleHomepageSlideRoutes(request, env, url)) ?? error('Not found', 404);
  }
  if (url.pathname.startsWith('/clan/seasonal-event/delve/')) {
    return (await handleDelveRoutes(request, env, url)) ?? error('Not found', 404);
  }
  if (url.pathname.startsWith('/clan/seasonal-event/signups')) {
    return (await handleSeasonalSignupRoutes(request, env, url)) ?? error('Not found', 404);
  }
  if (url.pathname.startsWith('/clan/drop-inbox')) {
    return handleDropInboxRoutes(request, env, url);
  }
  if (url.pathname.startsWith('/clan/drop-catalog')) {
    return handleDropCatalogRoutes(request, env, url);
  }

  // Each area matches exact method + path pairs, so no two areas claim the same request.
  return (
    (await handleSuggestionRoutes(request, env, url)) ??
    (await handleMemberRoutes(request, env, url)) ??
    (await handleSeasonalAdminRoutes(request, env, url, ctx)) ??
    (await handleSeasonalBoardRoutes(request, env, url)) ??
    (await handleProfileRoutes(request, env, url)) ??
    (await handleXpRaceRoutes(request, env, url))
  );
}
