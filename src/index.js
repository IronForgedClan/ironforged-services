/**
 * =============================================================================
 * ironforged-services - Cloudflare Worker
 * =============================================================================
 * 
 * Iron Forged clan API. Modular architecture with separate
 * route handlers for better maintainability and testability.
 * 
 * Routes (website gateway — api.<SITE_DOMAIN>):
 * - /health, /           - Health check and API info
 * - /auth/*              - Discord OAuth2 authentication
 * - /admin/devops/*       - Staff health board + usage metrics
 * - /clan/*              - Clan members, points, rankings
 * - /osrs/*              - OSRS API integrations
 * - /attendance/*        - Event attendance tracking
 * - /sesh-author-map     - Sesh.fyi author mapping
 *
 * Public host (api.<SITE_DOMAIN> only):
 * - /                    - Iron Forged public catalog
 * - /health              - Slim health
 * - /plugins             - Plugin catalog
 * - /plugins/events      - Clan event JSON for RuneLite / external clients
 * - /plugins/seasonal    - Drop catalog (serves while catalog exists, even if event ended)
 * - /plugins/seasonal/drops - Plugin drop submit → D1 inbox (passphrase or Bearer JWT)
 * Website gateway also exposes /clan/drop-inbox for staff review.
 * 
 * Databases:
 * - AUTH_DB (D1)         - Auth, RBAC, sessions
 * - EVENT_TRACK_DB (D1)  - Clan data, OSRS automation, attendance
 * 
 * @version see version.json
 */

import { handlePreflight, handlePublicPreflight, withCors, withPublicCors } from './utils/cors.js';
import { error } from './utils/response.js';
import { checkRateLimit, sweepRateLimits } from './utils/auth.js';
import { isPublicApiPath, isPublicIronforgedApiHost } from './lib/publicApiHost.js';

// Route handlers
import { handlePublicApiRoutes } from './routes/publicApi.js';
import { handleHealthRoutes } from './routes/health.js';
import { handleMediaRoutes } from './routes/media.js';
import { handleAuthRoutes } from './routes/auth.js';
import { handleAdminRoutes } from './routes/admin.js';
import {
  handleClanRoutes,
  runSheetMirrorCron,
} from './routes/clan.js';
import { runIronforgedMirrorCron } from './lib/ironforgedMirror.js';
import { runAttendanceNameSyncCron } from './lib/attendanceNameSync.js';
import { handleOsrsRoutes } from './routes/osrs.js';
import { handleForgeHeatRoutes } from './routes/forgeHeat.js';
import { runForgeHeatCron } from './lib/forgeHeatSync.js';
import { handleAttendanceRoutes } from './routes/attendance.js';
import { handleSeshRoutes } from './routes/sesh.js';
import { handleInternalRoutes } from './routes/internal.js';
import { cronsEnabled, maintenanceResponse } from './lib/flags.js';
import { initMetrics, recordRequest } from './lib/metrics.js';

const worker = {
  /**
   * Worker entrypoint. Handles CORS preflight, applies per-IP rate limiting, dispatches the
   * request to the matching route handler by path prefix, and wraps every response (including
   * 404s and unhandled errors) with CORS headers.
   *
   * @param {Request} request - The incoming request.
   * @param {object} env - Worker environment (DB bindings, secrets, config).
   * @param {ExecutionContext} ctx - Worker execution context.
   * @returns {Promise<Response>} The CORS-wrapped response.
   */
  async route(request, env, ctx) {
    const { method } = request;
    const url = new URL(request.url);

    // Public plugin/catalog surface on the API hosts; other paths use the gateway routing below.
    if (isPublicIronforgedApiHost(env, url.hostname) && isPublicApiPath(url.pathname)) {
      if (method === 'OPTIONS') {
        return handlePublicPreflight();
      }

      const paused = maintenanceResponse(request, env);
      if (paused) return withPublicCors(paused);

      const clientIP = request.headers.get('CF-Connecting-IP') || 'unknown';
      if (!(await checkRateLimit(clientIP, 120, env, ctx))) {
        return withPublicCors(error('Rate limit exceeded', 429));
      }

      try {
        const response = await handlePublicApiRoutes(request, env, url);
        return withPublicCors(response || error('Not found', 404));
      } catch (err) {
        console.error('Public API error:', err);
        return withPublicCors(error(`Internal server error: ${err.message}`, 500));
      }
    }

    // Handle CORS preflight
    if (method === 'OPTIONS') {
      return handlePreflight(request, env);
    }

    const paused = maintenanceResponse(request, env);
    if (paused) return withCors(paused, request, env);

    // Rate limiting (skip for health checks): 120 requests per IP per minute.
    if (!url.pathname.startsWith('/health')) {
      const clientIP = request.headers.get('CF-Connecting-IP') || 'unknown';
      const allowed = await checkRateLimit(clientIP, 120, env, ctx);
      if (!allowed) {
        return withCors(error('Rate limit exceeded', 429), request, env);
      }
    }

    try {
      let response = null;

      // Route to appropriate handler based on path prefix
      if (
        url.pathname === '/' ||
        url.pathname === '/health' ||
        url.pathname.startsWith('/health/')
      ) {
        response = await handleHealthRoutes(request, env, url);
      } else if (url.pathname.startsWith('/media/')) {
        response = await handleMediaRoutes(request, env, url);
      } else if (url.pathname.startsWith('/auth/')) {
        response = await handleAuthRoutes(request, env, url);
      } else if (url.pathname.startsWith('/admin/')) {
        response = await handleAdminRoutes(request, env, url);
      } else if (url.pathname === '/plugins' || url.pathname.startsWith('/plugins/')) {
        // Same plugin catalog/submit as the public API host.
        response = await handlePublicApiRoutes(request, env, url);
      } else if (url.pathname.startsWith('/clan/')) {
        response = await handleClanRoutes(request, env, url, ctx);
      } else if (url.pathname.startsWith('/osrs/')) {
        response = await handleOsrsRoutes(request, env, url);
      } else if (url.pathname === '/forge-heat') {
        response = await handleForgeHeatRoutes(request, env, ctx);
      } else if (url.pathname.startsWith('/attendance')) {
        response = await handleAttendanceRoutes(request, env, url);
      } else if (
        url.pathname === '/sesh-author-map' ||
        url.pathname === '/sesh-sync' ||
        url.pathname.startsWith('/sesh/')
      ) {
        response = await handleSeshRoutes(request, env, url);
      } else if (url.pathname.startsWith('/internal/')) {
        response = await handleInternalRoutes(request, env, url);
      }

      // Return response with CORS headers or 404
      if (response) {
        return withCors(response, request, env);
      }

      return withCors(error('Not found', 404), request, env);

    } catch (err) {
      console.error('Unhandled error:', err);
      return withCors(error(`Internal server error: ${err.message}`, 500), request, env);
    }
  },

  /**
   * Cron entrypoint. Refreshes the durable Google Sheets mirror (sheet_cache in EVENT_TRACK_DB) so
   * seasonal-event reads serve from D1 instead of hitting Google on the request path. Runs on the
   * schedule declared in wrangler.jsonc (triggers.crons).
   *
   * @param {ScheduledController} _event - The scheduled event (unused).
   * @param {object} env - Worker environment (DB bindings, secrets, config).
   * @param {ExecutionContext} ctx - Worker execution context.
   */
  /**
   * Counts the request (lib/metrics.js) around the router.
   *
   * @param {Request} request
   * @param {object} env
   * @param {ExecutionContext} ctx
   * @returns {Promise<Response>}
   */
  async fetch(request, env, ctx) {
    initMetrics(env);
    const started = Date.now();
    const response = await worker.route(request, env, ctx);
    recordRequest(new URL(request.url), request.method, response.status, Date.now() - started);
    return response;
  },

  async scheduled(_event, env, ctx) {
    if (!cronsEnabled(env)) return;
    initMetrics(env);
    const { runAuditedCron } = await import('./lib/audit.js');

    ctx.waitUntil(runAuditedCron(env, 'sheet_mirror', () => runSheetMirrorCron(env)));
    // seasonal_analytics cron disabled 2026-10-16: it fanned out one WOM /gained call per member
    // and WOM admins flagged the volume. The staff Seasonal Breakdown still computes on demand.
    // Mirror Iron Forged API (mithril/runite) into D1 — members, scores, breakdowns, ingots.
    // Rate-limited (30/min/route); cursor sync targets ~1h freshness.
    ctx.waitUntil(runAuditedCron(env, 'ironforged_mirror', () => runIronforgedMirrorCron(env)));
    // clan_xp_race cron disabled 2026-10-16 for the same WOM volume reason. The admin sync
    // button still steps it by hand; GET /clan/xp-race serves the last published snapshot.
    // Attendance: once a day, WOM group name-change feed → auto-rename attendance name + host rows.
    ctx.waitUntil(
      runAuditedCron(env, 'attendance_name_sync', () => runAttendanceNameSyncCron(env)),
    );
    // Forge Heat: once a day. Self-throttling — returns immediately unless
    // today's row is still missing.
    ctx.waitUntil(runAuditedCron(env, 'forge_heat', () => runForgeHeatCron(env)));

    // Expired rate-limit rows used to be swept by every request; one pass a
    // minute here does the same job without taxing the request path.
    ctx.waitUntil(sweepRateLimits(env));
  },
};

export default worker;
