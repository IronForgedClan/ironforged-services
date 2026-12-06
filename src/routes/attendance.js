/**
 * Attendance Routes
 * Event attendance tracking (Cruddy Panel).
 *
 * Ported from the standalone attendance-api so the unified gateway serves the
 * exact same surface. Reads/writes the shared `attendance-db` D1 database via
 * the ATTENDANCE_DB binding (same data the legacy worker used).
 */

import { json, error } from '../utils/response.js';
import { getAuthUser, getUserPermissions, isSuperAdmin } from '../utils/auth.js';
import { initAttendanceTables } from '../db/init.js';
import { auditUser } from '../lib/audit.js';
import { applyRenames, runAttendanceNameSyncScan } from '../lib/attendanceNameSync.js';

let attendanceTablesReady = false;

/**
 * Ensures the attendance schema exists on ATTENDANCE_DB (once per isolate).
 *
 * @param {D1Database} db
 * @returns {Promise<void>}
 */
async function ensureAttendanceTables(db) {
  // Share a done flag, never the in-flight promise: if the request that started the DDL is cancelled
  // (client gone), its D1 calls are cancelled too and every request awaiting that promise hangs
  // forever. Concurrent cold requests each run the idempotent DDL instead.
  if (attendanceTablesReady) return;
  await initAttendanceTables(db);
  attendanceTablesReady = true;
}

/**
 * Whether the caller may insert/update attendance records.
 * Events team members and legacy Cruddy editors both qualify.
 *
 * @param {{ permissions: string[], isSuper: boolean }} auth
 * @returns {boolean}
 */
function canEditAttendance(auth) {
  if (auth.isSuper) return true;
  return (
    auth.permissions.includes('edit_cruddy') || auth.permissions.includes('is_events_team_member')
  );
}

/**
 * Escape LIKE pattern special characters so user input can't inject wildcards.
 *
 * @param {string} str - Raw search fragment.
 * @returns {string} Escaped fragment safe for `LIKE ? ESCAPE '\\'`.
 */
function escapeLike(str) {
  return str.replace(/[%_\\]/g, '\\$&');
}

/**
 * Validate strict YYYY-MM-DD date format.
 *
 * @param {string} str - Candidate date string.
 * @returns {boolean} True when the string is a well-formed date.
 */
function isValidDate(str) {
  return /^\d{4}-\d{2}-\d{2}$/.test(str);
}

/**
 * Trim and clamp a string to a maximum length.
 *
 * @param {unknown} str - Candidate value.
 * @param {number} maxLength - Maximum retained length.
 * @returns {string} Sanitized string (empty when not a string).
 */
function sanitizeString(str, maxLength = 255) {
  if (typeof str !== 'string') return '';
  return str.trim().slice(0, maxLength);
}

/**
 * Normalize a list of candidate record ids into unique positive integers.
 *
 * @param {unknown[]} ids - Candidate ids from a request payload.
 * @returns {number[]} Sanitized, de-duplicated positive integer ids.
 */
function sanitizeRecordIds(ids) {
  if (!Array.isArray(ids)) return [];
  const parsed = ids
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value > 0);
  return [...new Set(parsed)];
}

/**
 * Resolve the authenticated caller plus their attendance-relevant permissions.
 *
 * @param {Request} request
 * @param {object} env - Worker environment.
 * @returns {Promise<{ user: object, permissions: string[], isSuper: boolean } | null>}
 */
async function resolveAttendanceUser(request, env) {
  const user = await getAuthUser(request, env);
  if (!user) return null;
  const permissions = await getUserPermissions(user.discord_id, env);
  const isSuper = isSuperAdmin(user.discord_id, env);
  return { user, permissions, isSuper };
}

/**
 * Handle attendance routes.
 *
 * @param {Request} request
 * @param {object} env - Worker environment.
 * @param {URL} url
 * @returns {Promise<Response|null>}
 */
export async function handleAttendanceRoutes(request, env, url) {
  const { method } = request;
  const db = env.ATTENDANCE_DB;

  // The unified gateway must bind the attendance database to serve these routes.
  if (!db) {
    return error('ATTENDANCE_DB is not configured', 500);
  }

  await ensureAttendanceTables(db);

  // ===========================================================================
  // LEADERBOARD (public)
  // ===========================================================================

  // GET /attendance - Leaderboard counts by player
  if (method === 'GET' && url.pathname === '/attendance') {
    const top = Math.min(parseInt(url.searchParams.get('top')) || 50, 500);
    const event = url.searchParams.get('event');
    const start = url.searchParams.get('start');
    const end = url.searchParams.get('end');

    let query = 'SELECT name, COUNT(*) as count FROM attendance WHERE 1=1';
    const params = [];

    if (event) {
      query += ' AND event = ?';
      params.push(event);
    }
    if (start && isValidDate(start)) {
      query += ' AND date >= ?';
      params.push(start);
    }
    if (end && isValidDate(end)) {
      query += ' AND date <= ?';
      params.push(end);
    }

    query += ' GROUP BY name ORDER BY count DESC LIMIT ?';
    params.push(top);

    const results = await db
      .prepare(query)
      .bind(...params)
      .all();
    return json({ results: results.results || [] });
  }

  // ===========================================================================
  // RECORDS (require authentication)
  // ===========================================================================

  // GET /attendance/records - List records with pagination
  if (method === 'GET' && url.pathname === '/attendance/records') {
    const auth = await resolveAttendanceUser(request, env);
    if (!auth) return error('Not authenticated', 401);
    if (
      !auth.isSuper &&
      !auth.permissions.includes('view_cruddy') &&
      !auth.permissions.includes('edit_cruddy') &&
      !auth.permissions.includes('is_events_team_member')
    ) {
      return error('Forbidden - needs Events Team or view_cruddy', 403);
    }

    const page = parseInt(url.searchParams.get('page')) || 1;
    const limit = Math.min(parseInt(url.searchParams.get('limit')) || 50, 10000);
    const name = url.searchParams.get('name');
    const event = url.searchParams.get('event');
    const host = url.searchParams.get('host');
    const start = url.searchParams.get('start');
    const end = url.searchParams.get('end');
    const offset = (page - 1) * limit;

    let query = 'SELECT * FROM attendance WHERE 1=1';
    let countQuery = 'SELECT COUNT(*) as total FROM attendance WHERE 1=1';
    const params = [];

    if (name) {
      query += " AND name LIKE ? ESCAPE '\\'";
      countQuery += " AND name LIKE ? ESCAPE '\\'";
      params.push(`%${escapeLike(name)}%`);
    }
    if (event) {
      query += ' AND event = ?';
      countQuery += ' AND event = ?';
      params.push(event);
    }
    if (host) {
      query += ' AND host = ?';
      countQuery += ' AND host = ?';
      params.push(host);
    }
    if (start && isValidDate(start)) {
      query += ' AND date >= ?';
      countQuery += ' AND date >= ?';
      params.push(start);
    }
    if (end && isValidDate(end)) {
      query += ' AND date <= ?';
      countQuery += ' AND date <= ?';
      params.push(end);
    }

    query += ' ORDER BY date DESC, id DESC LIMIT ? OFFSET ?';

    const records = await db
      .prepare(query)
      .bind(...params, limit, offset)
      .all();
    const total = await db
      .prepare(countQuery)
      .bind(...params)
      .first();

    return json({
      results: records.results || [],
      total: total?.total || 0,
      page,
      limit,
    });
  }

  // POST /attendance/records - Add a single record
  if (method === 'POST' && url.pathname === '/attendance/records') {
    const auth = await resolveAttendanceUser(request, env);
    if (!auth) return error('Not authenticated', 401);
    if (!canEditAttendance(auth)) {
      return error('Forbidden - needs Events Team or edit_cruddy', 403);
    }

    try {
      const body = await request.json();
      const { name, event, date, host } = body;

      if (!name || !date) return error('name and date are required');
      if (!isValidDate(date)) return error('Invalid date format. Use YYYY-MM-DD');

      const result = await db
        .prepare(
          `
        INSERT INTO attendance (name, event, date, host, recorded_by)
        VALUES (?, ?, ?, ?, ?)
      `,
        )
        .bind(
          sanitizeString(name, 50),
          event ? sanitizeString(event, 100) : null,
          date,
          host ? sanitizeString(host, 50) : null,
          auth.user.discord_id,
        )
        .run();

      await auditUser(
        env,
        auth.user,
        'attendance_record_create',
        { id: result.meta?.last_row_id, name, event, date, host },
        request,
      );
      return json({ success: true, id: result.meta?.last_row_id });
    } catch (err) {
      return error(err.message, 500);
    }
  }

  // PUT /attendance/records/:id - Update a record
  if (method === 'PUT' && url.pathname.match(/^\/attendance\/records\/\d+$/)) {
    const auth = await resolveAttendanceUser(request, env);
    if (!auth) return error('Not authenticated', 401);
    if (!canEditAttendance(auth)) {
      return error('Forbidden - needs Events Team or edit_cruddy', 403);
    }

    const id = parseInt(url.pathname.split('/').pop());

    try {
      const body = await request.json();
      const { name, event, date, host } = body;

      if (!name || !date) return error('name and date are required');
      if (!isValidDate(date)) return error('Invalid date format. Use YYYY-MM-DD');

      await db
        .prepare(
          `
        UPDATE attendance SET name = ?, event = ?, date = ?, host = ?
        WHERE id = ?
      `,
        )
        .bind(
          sanitizeString(name, 50),
          event ? sanitizeString(event, 100) : null,
          date,
          host ? sanitizeString(host, 50) : null,
          id,
        )
        .run();

      await auditUser(
        env,
        auth.user,
        'attendance_record_update',
        { id, name, event, date, host },
        request,
      );
      return json({ success: true });
    } catch (err) {
      return error(err.message, 500);
    }
  }

  // DELETE /attendance/records/batch - Bulk delete by ids or event/date scope
  if (method === 'DELETE' && url.pathname === '/attendance/records/batch') {
    const auth = await resolveAttendanceUser(request, env);
    if (!auth) return error('Not authenticated', 401);
    if (!canEditAttendance(auth)) {
      return error('Forbidden - needs Events Team or edit_cruddy', 403);
    }

    try {
      const body = await request.json().catch(() => ({}));
      const candidateIds = sanitizeRecordIds(body?.ids);
      const scopedEvent = body?.event ? sanitizeString(body.event, 100) : '';
      const scopedDate = body?.date ? String(body.date) : '';

      // Scoped bulk delete for one event/date group.
      if (scopedEvent && scopedDate) {
        if (!isValidDate(scopedDate)) return error('Invalid date format. Use YYYY-MM-DD');
        const scopedResult = await db
          .prepare('DELETE FROM attendance WHERE event = ? AND date = ?')
          .bind(scopedEvent, scopedDate)
          .run();
        const deleted = scopedResult?.meta?.changes || 0;
        await auditUser(
          env,
          auth.user,
          'attendance_records_delete',
          { deleted, event: scopedEvent, date: scopedDate },
          request,
        );
        return json({ success: true, deleted });
      }

      if (candidateIds.length === 0) {
        return error('ids array or event/date scope is required');
      }

      let deleted = 0;
      const CHUNK_SIZE = 500;
      for (let index = 0; index < candidateIds.length; index += CHUNK_SIZE) {
        const chunk = candidateIds.slice(index, index + CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');
        const result = await db
          .prepare(`DELETE FROM attendance WHERE id IN (${placeholders})`)
          .bind(...chunk)
          .run();
        deleted += Number(result?.meta?.changes || 0);
      }

      await auditUser(
        env,
        auth.user,
        'attendance_records_delete',
        { deleted, ids: candidateIds.length },
        request,
      );
      return json({ success: true, deleted });
    } catch (err) {
      return error(err.message, 500);
    }
  }

  // DELETE /attendance/records/:id - Delete a record
  if (method === 'DELETE' && url.pathname.match(/^\/attendance\/records\/\d+$/)) {
    const auth = await resolveAttendanceUser(request, env);
    if (!auth) return error('Not authenticated', 401);
    if (!canEditAttendance(auth)) {
      return error('Forbidden - needs Events Team or edit_cruddy', 403);
    }

    const id = parseInt(url.pathname.split('/').pop());
    await db.prepare('DELETE FROM attendance WHERE id = ?').bind(id).run();
    await auditUser(env, auth.user, 'attendance_record_delete', { id }, request);
    return json({ success: true });
  }

  // ===========================================================================
  // BATCH OPERATIONS
  // ===========================================================================

  // PUT /attendance/events/rename - Rename an event across records
  if (method === 'PUT' && url.pathname === '/attendance/events/rename') {
    const auth = await resolveAttendanceUser(request, env);
    if (!auth) return error('Not authenticated', 401);
    if (!canEditAttendance(auth)) {
      return error('Forbidden - needs Events Team or edit_cruddy', 403);
    }

    try {
      const body = await request.json();
      const { old_event, new_event, date } = body;

      if (!old_event || !new_event) return error('old_event and new_event are required');

      let query = 'UPDATE attendance SET event = ? WHERE event = ?';
      const params = [sanitizeString(new_event, 100), old_event];
      if (date) {
        if (!isValidDate(date)) return error('Invalid date format. Use YYYY-MM-DD');
        query += ' AND date = ?';
        params.push(date);
      }

      const result = await db
        .prepare(query)
        .bind(...params)
        .run();
      const updated = result.meta?.changes || 0;
      await auditUser(
        env,
        auth.user,
        'attendance_event_rename',
        { old_event, new_event, date: date || null, updated },
        request,
      );
      return json({ success: true, updated });
    } catch (err) {
      return error(err.message, 500);
    }
  }

  // PUT /attendance/events/host - Set host for an event/date combo
  if (method === 'PUT' && url.pathname === '/attendance/events/host') {
    const auth = await resolveAttendanceUser(request, env);
    if (!auth) return error('Not authenticated', 401);
    if (!canEditAttendance(auth)) {
      return error('Forbidden - needs Events Team or edit_cruddy', 403);
    }

    try {
      const body = await request.json();
      const { event, date, host } = body;

      if (!event || !date || !host) return error('event, date, and host are required');

      const result = await db
        .prepare(
          `
        UPDATE attendance SET host = ? WHERE event = ? AND date = ?
      `,
        )
        .bind(sanitizeString(host, 50), event, date)
        .run();

      const updated = result.meta?.changes || 0;
      await auditUser(
        env,
        auth.user,
        'attendance_event_host_set',
        { event, date, host, updated },
        request,
      );
      return json({ success: true, updated });
    } catch (err) {
      return error(err.message, 500);
    }
  }

  // PUT /attendance/hosts/rename - Rename a host across records
  if (method === 'PUT' && url.pathname === '/attendance/hosts/rename') {
    const auth = await resolveAttendanceUser(request, env);
    if (!auth) return error('Not authenticated', 401);
    if (!canEditAttendance(auth)) {
      return error('Forbidden - needs Events Team or edit_cruddy', 403);
    }

    try {
      const body = await request.json();
      const { old_host, new_host } = body;

      if (!old_host || !new_host) return error('old_host and new_host are required');

      const result = await db
        .prepare(
          `
        UPDATE attendance SET host = ? WHERE host = ?
      `,
        )
        .bind(sanitizeString(new_host, 50), old_host)
        .run();

      const updated = result.meta?.changes || 0;
      await auditUser(
        env,
        auth.user,
        'attendance_host_rename',
        { old_host, new_host, updated },
        request,
      );
      return json({ success: true, updated });
    } catch (err) {
      return error(err.message, 500);
    }
  }

  // PUT /attendance/players/rename - Rename a player across name + host columns
  if (method === 'PUT' && url.pathname === '/attendance/players/rename') {
    const auth = await resolveAttendanceUser(request, env);
    if (!auth) return error('Not authenticated', 401);
    if (!canEditAttendance(auth)) {
      return error('Forbidden - needs Events Team or edit_cruddy', 403);
    }

    try {
      const body = await request.json();
      const oldName = sanitizeString(body.old_name || body.old_player, 50);
      const newName = sanitizeString(body.new_name || body.new_player, 50);
      if (!oldName || !newName) return error('old_name and new_name are required');

      const [result] = await applyRenames(db, [{ old_name: oldName, new_name: newName }]);
      const updated = (result?.name_updated || 0) + (result?.host_updated || 0);
      await auditUser(
        env,
        auth.user,
        'attendance_player_rename',
        {
          old_name: oldName,
          new_name: newName,
          name_updated: result?.name_updated || 0,
          host_updated: result?.host_updated || 0,
          updated,
        },
        request,
      );
      return json({
        success: true,
        updated,
        name_updated: result?.name_updated || 0,
        host_updated: result?.host_updated || 0,
      });
    } catch (err) {
      return error(err.message, 500);
    }
  }

  // POST /attendance/name-sync/scan - Recent WOM group name changes vs attendance (no writes)
  if (method === 'POST' && url.pathname === '/attendance/name-sync/scan') {
    const auth = await resolveAttendanceUser(request, env);
    if (!auth) return error('Not authenticated', 401);
    if (!canEditAttendance(auth)) {
      return error('Forbidden - needs Events Team or edit_cruddy', 403);
    }

    try {
      const batch = await runAttendanceNameSyncScan(env);
      return json({
        proposals: batch.proposals,
        next_offset: batch.next_offset,
        done: batch.done,
        scanned: batch.scanned,
        total_rsns: batch.total_rsns,
        errors: batch.errors,
      });
    } catch (err) {
      return error(err.message, 500);
    }
  }

  // POST /attendance/name-sync/apply - Apply selected renames to name + host
  if (method === 'POST' && url.pathname === '/attendance/name-sync/apply') {
    const auth = await resolveAttendanceUser(request, env);
    if (!auth) return error('Not authenticated', 401);
    if (!canEditAttendance(auth)) {
      return error('Forbidden - needs Events Team or edit_cruddy', 403);
    }

    try {
      const body = await request.json().catch(() => ({}));
      const renames = Array.isArray(body.renames) ? body.renames : [];
      if (renames.length === 0) return error('renames array is required');
      if (renames.length > 200) return error('Too many renames in one request (max 200)');

      const normalized = renames
        .map((row) => ({
          old_name: sanitizeString(row?.old_name, 50),
          new_name: sanitizeString(row?.new_name, 50),
        }))
        .filter((row) => row.old_name && row.new_name);

      if (normalized.length === 0) return error('No valid renames provided');

      const applied = await applyRenames(db, normalized);
      const nameUpdated = applied.reduce((sum, row) => sum + (row.name_updated || 0), 0);
      const hostUpdated = applied.reduce((sum, row) => sum + (row.host_updated || 0), 0);
      await auditUser(
        env,
        auth.user,
        'attendance_name_sync_apply',
        {
          renames: normalized.length,
          name_updated: nameUpdated,
          host_updated: hostUpdated,
          updated: nameUpdated + hostUpdated,
        },
        request,
      );
      return json({
        success: true,
        applied,
        name_updated: nameUpdated,
        host_updated: hostUpdated,
        updated: nameUpdated + hostUpdated,
      });
    } catch (err) {
      return error(err.message, 500);
    }
  }

  // ===========================================================================
  // STATS
  // ===========================================================================

  // GET /attendance/stats - Aggregate statistics
  if (method === 'GET' && url.pathname === '/attendance/stats') {
    const auth = await resolveAttendanceUser(request, env);
    if (!auth) return error('Not authenticated', 401);

    const start = url.searchParams.get('start');
    const end = url.searchParams.get('end');

    let whereClause = 'WHERE 1=1';
    const params = [];
    if (start && isValidDate(start)) {
      whereClause += ' AND date >= ?';
      params.push(start);
    }
    if (end && isValidDate(end)) {
      whereClause += ' AND date <= ?';
      params.push(end);
    }

    const totalRecords = await db
      .prepare(`SELECT COUNT(*) as count FROM attendance ${whereClause}`)
      .bind(...params)
      .first();

    const uniquePlayers = await db
      .prepare(`SELECT COUNT(DISTINCT name) as count FROM attendance ${whereClause}`)
      .bind(...params)
      .first();

    const uniqueEvents = await db
      .prepare(`SELECT COUNT(DISTINCT event) as count FROM attendance ${whereClause}`)
      .bind(...params)
      .first();

    const topEvents = await db
      .prepare(
        `
      SELECT event, COUNT(*) as count FROM attendance ${whereClause}
      GROUP BY event ORDER BY count DESC LIMIT 10
    `,
      )
      .bind(...params)
      .all();

    return json({
      total_records: totalRecords?.count || 0,
      unique_players: uniquePlayers?.count || 0,
      unique_events: uniqueEvents?.count || 0,
      top_events: topEvents.results || [],
    });
  }

  // ===========================================================================
  // BULK INSERTS
  // ===========================================================================

  // POST /attendance/bulk - Authenticated bulk insert (event parser submissions)
  // Replaces the legacy `POST /` endpoint the standalone worker exposed at its root.
  if (method === 'POST' && url.pathname === '/attendance/bulk') {
    const auth = await resolveAttendanceUser(request, env);
    if (!auth) return error('Not authenticated', 401);
    if (!canEditAttendance(auth)) {
      return error('Forbidden - needs Events Team or edit_cruddy', 403);
    }

    try {
      const body = await request.json();
      const { names, event, date, host } = body;

      if (!names || !Array.isArray(names) || names.length === 0) {
        return error('names array is required');
      }
      if (!date || !isValidDate(date)) return error('Valid date (YYYY-MM-DD) is required');

      // One D1 batch (single round-trip) instead of an await-per-name insert loop.
      const statements = [];
      for (const name of names) {
        if (!name || typeof name !== 'string') continue;
        statements.push(
          db
            .prepare(
              `
            INSERT INTO attendance (name, event, date, host, recorded_by)
            VALUES (?, ?, ?, ?, ?)
          `,
            )
            .bind(
              sanitizeString(name.trim(), 50),
              event ? sanitizeString(event, 100) : null,
              date,
              host ? sanitizeString(host, 50) : null,
              auth.user.discord_id,
            ),
        );
      }
      if (statements.length > 0) {
        await db.batch(statements);
      }

      await auditUser(
        env,
        auth.user,
        'attendance_bulk_insert',
        { inserted: statements.length, event: event || null, date, host: host || null },
        request,
      );
      return json({ success: true, inserted: statements.length });
    } catch (err) {
      return error(err.message, 500);
    }
  }

  return null;
}
