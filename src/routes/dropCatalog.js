/**
 * The notable-drop catalog (which bosses and items the plugin and Submit Drop accept), for the
 * site's staff Drop Catalog page and the submit form.
 * - GET /clan/drop-catalog/live: signed in
 * - GET|POST /clan/drop-catalog, POST /clan/drop-catalog/bulk, GET|PATCH|DELETE /clan/drop-catalog/:id:
 *   signed in + edit_cruddy, manage_osrs or is_seasonal_team_member (or super admin)
 */

import { json, error } from '../utils/response.js';
import { getAuthUser, getUserPermissions, isSuperAdmin } from '../utils/auth.js';
import {
  deleteDropCatalogItem,
  getDropCatalogItem,
  listDropCatalog,
  resolveSubmitCatalog,
  parseOptionalItemId,
  patchDropCatalogItem,
  setDropCatalogEnabledBulk,
  upsertDropCatalogItem,
} from '../lib/dropCatalog.js';

/**
 * @param {Request} request
 * @param {object} env
 * @returns {Promise<{ ok: true, user: object }|{ ok: false, status: number, error: string }>}
 */
async function requireCatalogStaff(request, env) {
  const user = await getAuthUser(request, env);
  if (!user) return { ok: false, status: 401, error: 'Not authenticated' };
  if (isSuperAdmin(user.discord_id, env)) return { ok: true, user };
  const permissions = await getUserPermissions(user.discord_id, env);
  if (
    permissions.includes('edit_cruddy') ||
    permissions.includes('manage_osrs') ||
    permissions.includes('is_seasonal_team_member')
  ) {
    return { ok: true, user };
  }
  return { ok: false, status: 403, error: 'Forbidden - needs Seasonal Team or manage_osrs' };
}

/**
 * @param {Request} request
 * @param {object} env
 * @param {URL} url
 * @returns {Promise<Response|null>}
 */
export async function handleDropCatalogRoutes(request, env, url) {
  const { method } = request;
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (!path.startsWith('/clan/drop-catalog')) return null;

  const db = env.EVENT_TRACK_DB;

  if (method === 'GET' && path === '/clan/drop-catalog/live') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const resolved = await resolveSubmitCatalog(db);
    return json({
      source: resolved.source,
      items: resolved.items,
      enabled_count: resolved.enabled_count,
    });
  }

  const auth = await requireCatalogStaff(request, env);
  if (!auth.ok) return error(auth.error, auth.status);

  if (method === 'GET' && path === '/clan/drop-catalog') {
    const items = await listDropCatalog(db);
    const enabledCount = items.filter((row) => row.enabled).length;
    return json({
      items,
      enabled_count: enabledCount,
      managed_count: items.length,
      source: 'd1',
    });
  }

  if (method === 'POST' && path === '/clan/drop-catalog/bulk') {
    let body;
    try {
      body = await request.json();
    } catch {
      return error('Invalid JSON body', 400);
    }
    const ids = Array.isArray(body?.ids) ? body.ids : [];
    if (!ids.length) return error('ids is required', 400);
    const enabled = body?.enabled !== false && body?.enabled !== 0;
    const updated = await setDropCatalogEnabledBulk(db, ids, enabled);
    return json({ success: true, updated, enabled });
  }

  if (method === 'POST' && path === '/clan/drop-catalog') {
    let body;
    try {
      body = await request.json();
    } catch {
      return error('Invalid JSON body', 400);
    }
    try {
      const item = await upsertDropCatalogItem(db, {
        boss: body?.boss,
        item: body?.item,
        enabled: body?.enabled,
        base_damage: body?.base_damage,
        available_at: body?.available_at,
        item_image_url: body?.item_image_url,
        item_id: parseOptionalItemId(body?.item_id),
        source: 'manual',
      });
      return json(item, 201);
    } catch (err) {
      return error(err.message || 'Could not save catalog item', 400);
    }
  }

  const idMatch = path.match(/^\/clan\/drop-catalog\/([^/]+)$/);
  if (idMatch) {
    const id = decodeURIComponent(idMatch[1]);

    if (method === 'GET') {
      const item = await getDropCatalogItem(db, id);
      if (!item) return error('Catalog item not found', 404);
      return json(item);
    }

    if (method === 'PATCH') {
      let body;
      try {
        body = await request.json();
      } catch {
        return error('Invalid JSON body', 400);
      }
      const hasEnabled = Object.prototype.hasOwnProperty.call(body || {}, 'enabled');
      const hasItemId = Object.prototype.hasOwnProperty.call(body || {}, 'item_id');
      if (!hasEnabled && !hasItemId) return error('enabled or item_id is required', 400);
      try {
        const updated = await patchDropCatalogItem(db, id, {
          ...(hasEnabled ? { enabled: body.enabled } : {}),
          ...(hasItemId ? { item_id: parseOptionalItemId(body.item_id) } : {}),
        });
        if (!updated) return error('Catalog item not found', 404);
        return json(updated);
      } catch (err) {
        return error(err.message || 'Could not update catalog item', 400);
      }
    }

    if (method === 'DELETE') {
      const deleted = await deleteDropCatalogItem(db, id);
      if (!deleted) return error('Catalog item not found', 404);
      return json({ success: true });
    }

    return error('Method not allowed', 405);
  }

  return error('Not found', 404);
}
