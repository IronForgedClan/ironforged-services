/**
 * Staff review of the notable-drop inbox, for the site's staff Drop Inbox page. Every route needs
 * sign-in + edit_cruddy, is_events_team_member or is_seasonal_team_member (or super admin):
 * GET /clan/drop-inbox, POST /clan/drop-inbox/purge-rejected, GET /clan/drop-inbox/:id/screenshot,
 * GET|PATCH|DELETE /clan/drop-inbox/:id, and super admins only POST /clan/drop-inbox/:id/ai-check
 * (re-runs the AI suggestion).
 */

import { mediaUrl } from '../lib/media.js';
import { json, error } from '../utils/response.js';
import { getAuthUser, getUserPermissions, isSuperAdmin } from '../utils/auth.js';
import {
  DROP_INBOX_STATUSES,
  deleteRejectedDropInbox,
  getDropInbox,
  listDropInbox,
  purgeRejectedDropInbox,
  resolveInboxScreenshotKey,
  reviewDropInbox,
} from '../lib/dropInbox.js';
import { checkSubmission } from '../lib/submissionCheck.js';
import { boardDims, computeUnlocked, tileKey } from '../lib/delve.js';
import {
  completedTileKeys,
  getDelveBoard,
  getDelveClaimStatus,
  listDelveTasks,
  petRowsUsed,
} from '../lib/delveStore.js';

/**
 * Why approving Delve claim `id` must be refused, or null. Counts every other claim (this row left out):
 * refuse when the tile already has all the approvals it needs, or isn't unlocked by the team's completed tiles.
 */
async function delveApproveBlock(db, id) {
  const row = await db
    .prepare('SELECT event_id, team_slot, delve_task_id, delve_pet FROM drop_inbox WHERE id = ?')
    .bind(id)
    .first();
  if (!row?.delve_task_id) return null;
  const [board, status, tasks] = await Promise.all([
    getDelveBoard(db, row.event_id, row.team_slot),
    getDelveClaimStatus(db, row.event_id, row.team_slot, { excludeId: id }),
    listDelveTasks(db, row.event_id),
  ]);
  const tile = board.find((b) => b.task_id === row.delve_task_id);
  if (!tile) return null;
  const tasksById = new Map(tasks.map((t) => [t.id, t]));
  const required = tasksById.get(row.delve_task_id)?.required_count ?? 1;
  const c = status.get(row.delve_task_id);
  if ((c?.approved ?? 0) >= required || c?.petApproved) return 'Tile already complete';
  if (row.delve_pet && petRowsUsed(board, status, { approvedOnly: true }).has(tile.row_index)) {
    return 'Pet already used in this row';
  }
  const done = completedTileKeys(board, tasksById, status);
  return computeUnlocked(done, boardDims(board)).has(tileKey(tile.row_index, tile.col_index))
    ? null
    : 'Tile is locked';
}

/**
 * Who may review inbox rows: super admin, edit_cruddy, is_events_team_member or is_seasonal_team_member.
 *
 * @param {Request} request
 * @param {object} env
 * @returns {Promise<{ ok: true, user: object }|{ ok: false, status: number, error: string }>}
 */
async function requireDropInboxAccess(request, env) {
  const user = await getAuthUser(request, env);
  if (!user) return { ok: false, status: 401, error: 'Not authenticated' };
  if (isSuperAdmin(user.discord_id, env)) return { ok: true, user };
  const permissions = await getUserPermissions(user.discord_id, env);
  if (
    permissions.includes('edit_cruddy') ||
    permissions.includes('is_events_team_member') ||
    permissions.includes('is_seasonal_team_member')
  ) {
    return { ok: true, user };
  }
  return {
    ok: false,
    status: 403,
    error: 'Forbidden - needs Seasonal Team, Events Team, or edit_cruddy',
  };
}

/**
 * @param {object} user
 * @returns {string}
 */
function reviewerLabel(user) {
  return user.username
    ? `${user.username} (${user.discord_id})`
    : String(user.discord_id || 'unknown');
}

/**
 * @param {Request} request
 * @param {object} env
 * @param {URL} url
 * @returns {Promise<Response|null>}
 */
export async function handleDropInboxRoutes(request, env, url) {
  const { method } = request;
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (!path.startsWith('/clan/drop-inbox')) return null;

  const db = env.EVENT_TRACK_DB;
  const auth = await requireDropInboxAccess(request, env);
  if (!auth.ok) return error(auth.error, auth.status);

  if (method === 'GET' && path === '/clan/drop-inbox') {
    const listed = await listDropInbox(db, {
      status: url.searchParams.get('status') || 'pending',
      source: url.searchParams.get('source') || '',
      ai: url.searchParams.get('ai') || '',
      q: url.searchParams.get('q') || '',
      from: url.searchParams.get('from') || '',
      to: url.searchParams.get('to') || '',
      limit: url.searchParams.get('limit'),
      offset: url.searchParams.get('offset'),
    });
    return json({ ...listed, items: listed.items.map((r) => withImageUrl(r, url.origin)) });
  }

  if (method === 'POST' && path === '/clan/drop-inbox/purge-rejected') {
    const result = await purgeRejectedDropInbox(db, env.SUBMISSIONS_BUCKET);
    return json({ success: true, ...result });
  }

  const screenshotMatch = path.match(/^\/clan\/drop-inbox\/([^/]+)\/screenshot$/);
  if (screenshotMatch && method === 'GET') {
    const id = decodeURIComponent(screenshotMatch[1]);
    const row = await getDropInbox(db, id);
    if (!row) return error('Drop not found', 404);
    const key = resolveInboxScreenshotKey(row, row.data);
    if (!key) return error('Screenshot not found', 404);
    const bucket = env.SUBMISSIONS_BUCKET;
    if (!bucket) return error('Screenshot storage is unavailable', 503);
    const object = await bucket.get(key);
    if (!object) return error('Screenshot not found', 404);
    return new Response(object.body, {
      status: 200,
      headers: {
        // Older objects may carry a client-chosen type; only image types render inline.
        'Content-Type': /^image\/(png|jpe?g|webp)$/i.test(object.httpMetadata?.contentType || '')
          ? object.httpMetadata.contentType
          : 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=300',
      },
    });
  }

  // One Claude call per click, so only super admins may spend it.
  const aiMatch = method === 'POST' && path.match(/^\/clan\/drop-inbox\/([^/]+)\/ai-check$/);
  if (aiMatch) {
    if (!isSuperAdmin(auth.user.discord_id, env)) return error('Forbidden - super admin only', 403);
    const id = decodeURIComponent(aiMatch[1]);
    const outcome = await checkSubmission(env, id, { force: true });
    if (outcome.skipped === 'not_found') return error('Drop not found', 404);
    if (outcome.skipped) return error(`Cannot check: ${outcome.skipped}`, 409);
    return json(withImageUrl(await getDropInbox(db, id), url.origin));
  }

  const idMatch = path.match(/^\/clan\/drop-inbox\/([^/]+)$/);
  if (idMatch) {
    const id = decodeURIComponent(idMatch[1]);

    if (method === 'GET') {
      const row = await getDropInbox(db, id);
      if (!row) return error('Drop not found', 404);
      return json(withImageUrl(row, url.origin));
    }

    if (method === 'DELETE') {
      const result = await deleteRejectedDropInbox(db, env.SUBMISSIONS_BUCKET, id);
      if (!result.ok) return error(result.error, result.status);
      return json({ success: true, ...result });
    }

    if (method === 'PATCH') {
      let body;
      try {
        body = await request.json();
      } catch {
        return error('Invalid JSON body', 400);
      }
      const status = String(body?.status || '')
        .trim()
        .toLowerCase();
      if (status !== 'approved' && status !== 'rejected') {
        return error(
          `status must be approved or rejected (not ${DROP_INBOX_STATUSES.join('/')})`,
          400,
        );
      }
      if (status === 'approved') {
        const blocked = await delveApproveBlock(db, id);
        if (blocked) return error(blocked, 409);
      }
      try {
        const updated = await reviewDropInbox(db, id, {
          status,
          reviewedBy: reviewerLabel(auth.user),
          note: body?.note,
        });
        if (!updated) return error('Drop not found', 404);
        return json(withImageUrl(updated, url.origin));
      } catch (err) {
        return error(err.message || 'Review failed', 400);
      }
    }

    return error('Method not allowed', 405);
  }

  return error('Not found', 404);
}

const withImageUrl = (row, origin) => ({
  ...row,
  imageUrl: mediaUrl(origin, row.screenshot_key || row.screenshot_url),
});
