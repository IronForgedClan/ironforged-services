/**
 * Worker entry. fetch: public plugin hosts first, then CORS preflight, maintenance pause, per-IP
 * rate limit and dispatch by path prefix to src/routes/*. scheduled: the every-minute cron runs
 * sheet_mirror, ironforged_mirror, attendance_name_sync, forge_heat, activity_snapshot and the rate-limit sweep.
 */

import { handlePreflight, handlePublicPreflight, withCors, withPublicCors } from './utils/cors.js';
import { error } from './utils/response.js';
import { checkRateLimit, sweepRateLimits } from './utils/auth.js';
import { isPublicApiPath, isPublicIronforgedApiHost } from './lib/publicApiHost.js';

import { handlePublicApiRoutes } from './routes/publicApi.js';
import { handleHealthRoutes } from './routes/health.js';
import { handleMediaRoutes } from './routes/media.js';
import { handleAuthRoutes } from './routes/auth/index.js';
import { handlePreviewRoutes } from './routes/preview.js';
import { handleAdminRoutes } from './routes/admin.js';
import { handleClanRoutes } from './routes/clan/index.js';
import { runSheetMirrorCron } from './routes/clan/sheets.js';
import { runActivitySnapshotCron } from './lib/activitySnapshot.js';
import { runIronforgedMirrorCron } from './lib/ironforgedMirror.js';
import { runAttendanceNameSyncCron } from './lib/attendanceNameSync.js';
import { handleOsrsRoutes } from './routes/osrs.js';
import { handleForgeHeatRoutes } from './routes/forgeHeat.js';
import { runForgeHeatCron } from './lib/forgeHeatSync.js';
import { handleAttendanceRoutes } from './routes/attendance.js';
import { handleSeshRoutes } from './routes/sesh.js';
import { handleInternalRoutes } from './routes/internal.js';
import { maintenanceResponse } from './lib/flags.js';
import { dueJobs, publishLocalJobs, runCronJob } from './lib/stagingCopy.js';
import { installStagingOutboundGuard } from './lib/stagingOutbound.js';
import { applyPreview } from './lib/preview.js';
import { initMetrics, recordRequest } from './lib/metrics.js';
import { getRequestClient } from './lib/v1.js';
import { handleDocsRoutes } from './routes/docs.js';
import { handleV1Routes } from './routes/v1/index.js';
import './routes/v1/applicants.js';
import './routes/v1/events.js';
import './routes/v1/attendance.js';
import './routes/v1/competitions.js';
import './routes/v1/seasonal.js';
import './routes/v1/delve.js';
import './routes/v1/activity.js';
import './routes/v1/metrics.js';

/** What each scheduled job runs; the names are the keys of COPY_PLAN in lib/stagingCopy.js. */
const CRON_RUNNERS = {
  // Refreshes the Google Sheets mirror (sheet_cache) so seasonal reads never wait on Google.
  sheet_mirror: runSheetMirrorCron,
  // Iron Forged API -> D1 (members, scores, breakdowns, ingots), within its 30/min/route limit;
  // the cursor sync aims for about an hour's freshness.
  ironforged_mirror: runIronforgedMirrorCron,
  // Once a day: renames attendance name and host rows from the WOM group name-change feed.
  attendance_name_sync: runAttendanceNameSyncCron,
  // Recomputes at most every six hours (REFRESH_INTERVAL_MS); other ticks return at once.
  forge_heat: runForgeHeatCron,
  // One RuneProfile clan-feed request per 15 minutes (INTERVAL_MS); other ticks return at once.
  activity_snapshot: runActivitySnapshotCron,
};

const worker = {
  /**
   * Handles CORS preflight, the maintenance pause and per-IP rate limiting, dispatches by path
   * prefix, and wraps every response (404s and unhandled errors included) with CORS headers.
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
        const response = await handlePublicApiRoutes(request, env, url, ctx);
        return withPublicCors(response || error('Not found', 404));
      } catch (err) {
        console.error('Public API error:', err);
        return withPublicCors(error(`Internal server error: ${err.message}`, 500));
      }
    }

    if (method === 'OPTIONS') {
      return handlePreflight(request, env);
    }

    const paused = maintenanceResponse(request, env);
    if (paused) return withCors(paused, request, env);

    // Rate limiting (skip for health checks): 120 requests per IP per minute. /v1 is limited per
    // key inside its gate, so a bot behind one IP gets the v1 envelope rather than this plain 429.
    if (!url.pathname.startsWith('/health') && !url.pathname.startsWith('/v1/')) {
      const clientIP = request.headers.get('CF-Connecting-IP') || 'unknown';
      const allowed = await checkRateLimit(clientIP, 120, env, ctx);
      if (!allowed) {
        return withCors(error('Rate limit exceeded', 429), request, env);
      }
    }

    try {
      let response = null;

      if (
        url.pathname === '/' ||
        url.pathname === '/health' ||
        url.pathname.startsWith('/health/')
      ) {
        response = await handleHealthRoutes(request, env, url);
      } else if (url.pathname.startsWith('/media/')) {
        response = await handleMediaRoutes(request, env, url);
      } else if (url.pathname.startsWith('/auth/')) {
        response =
          (await handlePreviewRoutes(request, env, url)) ??
          (await handleAuthRoutes(request, env, url));
      } else if (url.pathname.startsWith('/admin/')) {
        response = await handleAdminRoutes(request, env, url);
      } else if (url.pathname === '/plugins' || url.pathname.startsWith('/plugins/')) {
        // Same plugin catalog/submit as the public API host.
        response = await handlePublicApiRoutes(request, env, url, ctx);
      } else if (url.pathname.startsWith('/clan/')) {
        response = await handleClanRoutes(request, env, url, ctx);
      } else if (url.pathname.startsWith('/osrs/')) {
        response = await handleOsrsRoutes(request, env, url, ctx);
      } else if (url.pathname === '/forge-heat') {
        response = await handleForgeHeatRoutes(request, env, ctx);
      } else if (url.pathname.startsWith('/attendance')) {
        response = await handleAttendanceRoutes(request, env, url);
      } else if (url.pathname === '/sesh-author-map' || url.pathname.startsWith('/sesh/')) {
        response = await handleSeshRoutes(request, env, url);
      } else if (url.pathname.startsWith('/internal/')) {
        response = await handleInternalRoutes(request, env, url);
      } else if (url.pathname === '/docs') {
        response = handleDocsRoutes(request, url);
      } else if (url.pathname === '/v1' || url.pathname.startsWith('/v1/')) {
        response = await handleV1Routes(request, env, url, ctx);
      }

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
   * Counts the request (lib/metrics.js) around the router.
   *
   * @param {Request} request
   * @param {object} env
   * @param {ExecutionContext} ctx
   * @returns {Promise<Response>}
   */
  async fetch(request, env, ctx) {
    installStagingOutboundGuard(env);
    env = await applyPreview(request, env);
    initMetrics(env);
    const started = Date.now();
    const response = await worker.route(request, env, ctx);
    recordRequest(
      new URL(request.url),
      request.method,
      response.status,
      Date.now() - started,
      getRequestClient(request),
    );
    return response;
  },

  /**
   * Cron entry, every minute (wrangler.jsonc triggers.crons). Each job decides for itself whether
   * it is due, so this only fans out. Prod: CRONS_ENABLED off skips them all. Staging: only STAGING_JOBS.
   *
   * @param {ScheduledController} _event - Unused.
   * @param {object} env
   * @param {ExecutionContext} ctx
   */
  async scheduled(_event, env, ctx) {
    installStagingOutboundGuard(env);
    const staging = env.ENVIRONMENT === 'staging';
    // Staging's tick only tells prod which jobs it runs itself, then runs those (STAGING_JOBS).
    if (staging) await publishLocalJobs(env).catch((err) => console.error('[staging-jobs]', err));
    const jobs = dueJobs(env);
    if (!jobs.length) return;
    initMetrics(env);

    for (const job of jobs) ctx.waitUntil(runCronJob(env, job, () => CRON_RUNNERS[job](env)));
    if (staging) return;

    // Sweeping expired rate-limit rows here keeps that D1 write off the request path.
    ctx.waitUntil(sweepRateLimits(env));
  },
};

export default worker;
