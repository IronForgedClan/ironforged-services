/**
 * Seasonal team roster — storage, validation, and plugin shaping.
 *
 * Backs `GET /plugins/seasonal/teams` (read, public) and the staff write route on
 * `/clan/seasonal-event/teams`.
 *
 * The event id is the roster key: players get it from staff and type it into the plugin.
 * No public route reports it (`GET /plugins/seasonal` deliberately leaves it out).
 */

import { getActiveSeasonalEvent } from '../routes/clan/seasonalEvent.js';
import { loadDropInboxConfig } from './dropInboxConfig.js';

/**
 * Plugin hard cap. The RuneLite plugin renders at most this many team badges
 * (EventTeamService.MAX_TEAMS, and EventListConfig.teamCount is @Range(min = 1, max = 10)), so
 * anything past slot 10 never reaches a player — it is silently dropped client-side. Reject on
 * write instead, so staff find out at save time rather than wondering why a team never appears.
 */
export const MAX_TEAMS = 10;

/** Only `#RRGGBB` is accepted; the plugin falls back to its forge palette for anything else. */
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

/**
 * Create the roster table when missing.
 *
 * @param {D1Database} db The EVENT_TRACK_DB binding.
 * @returns {Promise<void>}
 */
async function ensureSeasonalTeamsTable(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS seasonal_teams (
        event_id TEXT NOT NULL,
        slot INTEGER NOT NULL,
        key TEXT,
        name TEXT,
        color TEXT,
        members_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (event_id, slot)
      )`,
    )
    .run();
}

/**
 * Coerce one roster entry to an RSN string.
 *
 * Accepts the three shapes the contract allows so staff clients can post whichever they hold:
 * a bare string, `{ rsn }`, or `{ name }`.
 *
 * @param {unknown} entry
 * @returns {string|null} Trimmed RSN, or null when the entry carries no usable name.
 */
export function normalizeMember(entry) {
  if (typeof entry === 'string') return entry.trim() || null;
  if (entry && typeof entry === 'object') {
    const value = entry.rsn ?? entry.name ?? entry.player;
    if (typeof value === 'string') return value.trim() || null;
  }
  return null;
}

/**
 * Validate a team colour.
 *
 * @param {unknown} value
 * @returns {string|null} The colour when it is `#RRGGBB`, else null so the plugin uses its default.
 */
export function normalizeColor(value) {
  const raw = String(value ?? '').trim();
  return HEX_COLOR.test(raw) ? raw : null;
}

/**
 * Normalize and validate a staff-supplied team list.
 *
 * Slots are assigned by array order when omitted, matching the plugin's own fallback. Duplicate
 * RSNs across teams are deliberately preserved — the plugin resolves them (first team wins) and
 * surfaces a conflict warning, which is more useful to staff than a silent server-side drop.
 *
 * @param {unknown} input Raw `teams` array from the request body.
 * @returns {{ teams: Array<{slot:number,key:string|null,name:string|null,color:string|null,members:string[]}>, errors: string[] }}
 */
export function normalizeTeams(input) {
  const errors = [];
  if (!Array.isArray(input)) {
    return { teams: [], errors: ['teams must be an array'] };
  }
  if (input.length > MAX_TEAMS) {
    errors.push(`teams exceeds the ${MAX_TEAMS}-team plugin cap (got ${input.length})`);
    return { teams: [], errors };
  }

  const teams = [];
  const usedSlots = new Set();

  input.forEach((raw, index) => {
    const entry = raw && typeof raw === 'object' ? raw : {};
    const slotRaw = entry.slot ?? index + 1;
    const slot = Number(slotRaw);

    if (!Number.isInteger(slot) || slot < 1 || slot > MAX_TEAMS) {
      errors.push(`teams[${index}].slot must be an integer 1-${MAX_TEAMS}`);
      return;
    }
    if (usedSlots.has(slot)) {
      errors.push(`teams[${index}].slot ${slot} is used more than once`);
      return;
    }
    usedSlots.add(slot);

    const membersRaw = entry.members ?? entry.players ?? [];
    if (!Array.isArray(membersRaw)) {
      errors.push(`teams[${index}].members must be an array`);
      return;
    }

    const name = String(entry.name ?? entry.label ?? '').trim() || null;
    const key = String(entry.key ?? '').trim() || null;
    const color = entry.color == null || entry.color === '' ? null : normalizeColor(entry.color);
    if (entry.color != null && entry.color !== '' && color === null) {
      errors.push(`teams[${index}].color must be #RRGGBB`);
      return;
    }

    teams.push({
      slot,
      key,
      name,
      color,
      members: membersRaw.map(normalizeMember).filter(Boolean),
    });
  });

  teams.sort((a, b) => a.slot - b.slot);
  return { teams, errors };
}

/**
 * Resolve which seasonal event the roster belongs to.
 *
 * Mirrors `getPublicSeasonalSnapshot` so the plugin's catalog id and roster id always agree.
 *
 * @param {object} env
 * @param {string|null} requestedId Optional `event_id` query param.
 * @returns {Promise<{ eventId: string|null, configuredId: string|null }>}
 */
export async function resolveRosterEventId(env, requestedId) {
  // The roster belongs to the event staff are working on, so Config, Teams and Delve share one id.
  // The drop-inbox id only covers the offseason, when no seasonal event exists.
  const current = await getActiveSeasonalEvent(env.EVENT_TRACK_DB).catch(() => null);
  const config = current?.id ? null : await loadDropInboxConfig(env.EVENT_TRACK_DB);
  const configuredId = current?.id
    ? String(current.id)
    : config.seasonal_event_id || config.plugin_keyword || null;
  const wanted = String(requestedId ?? '').trim();
  return { eventId: wanted || configuredId, configuredId };
}

/**
 * Look up a display name for an event id, when one happens to exist in `seasonal_events`.
 *
 * Purely cosmetic — the contract marks `event_name` optional, so a miss is not an error.
 *
 * @param {D1Database} db
 * @param {string} eventId
 * @returns {Promise<string|null>}
 */
async function lookupEventName(db, eventId) {
  const row = await db
    .prepare('SELECT name FROM seasonal_events WHERE id = ? LIMIT 1')
    .bind(eventId)
    .first()
    .catch(() => null);
  const name = String(row?.name ?? '').trim();
  return name || null;
}

/**
 * Read the stored roster for an event.
 *
 * @param {D1Database} db
 * @param {string} eventId
 * @returns {Promise<{ teams: object[], updatedAt: string|null }>} Empty teams when nothing is configured.
 */
export async function getSeasonalTeams(db, eventId) {
  await ensureSeasonalTeamsTable(db);
  const result = await db
    .prepare(
      'SELECT slot, key, name, color, members_json, updated_at FROM seasonal_teams WHERE event_id = ? ORDER BY slot ASC',
    )
    .bind(eventId)
    .all();

  const rows = result?.results || [];
  let updatedAt = null;

  const teams = rows.slice(0, MAX_TEAMS).map((row) => {
    if (row.updated_at && (!updatedAt || row.updated_at > updatedAt)) updatedAt = row.updated_at;
    let members = [];
    try {
      const parsed = JSON.parse(row.members_json || '[]');
      if (Array.isArray(parsed)) members = parsed.map(normalizeMember).filter(Boolean);
    } catch {
      // A malformed row should not take down the whole roster — treat it as an empty team.
      members = [];
    }
    const team = { slot: Number(row.slot), members };
    if (row.key) team.key = row.key;
    if (row.name) team.name = row.name;
    if (row.color) team.color = row.color;
    return team;
  });

  return { teams, updatedAt };
}

/**
 * Build the plugin-facing roster payload.
 *
 * @param {object} env
 * @param {string|null} requestedId Optional `event_id` query param.
 * @returns {Promise<{ status: number, body: object }>} 404 when no event resolves, else 200.
 */
export async function getPluginTeamsResponse(env, requestedId) {
  const db = env.EVENT_TRACK_DB;
  const { eventId } = await resolveRosterEventId(env, requestedId);

  if (!eventId) {
    return { status: 404, body: { ok: false, error: 'No active seasonal event' } };
  }

  const { teams, updatedAt } = await getSeasonalTeams(db, eventId);
  const eventName = await lookupEventName(db, eventId);

  // An empty roster is a valid 200 per the contract: the plugin keeps its previous local
  // roster and shows "no teams" rather than wiping what the user already has.
  const body = { ok: true, event_id: eventId, teams };
  if (eventName) body.event_name = eventName;
  if (updatedAt) body.updated_at = new Date(`${updatedAt}Z`).toISOString();

  return { status: 200, body };
}

/**
 * Replace the stored roster for an event.
 *
 * Delete-then-insert so removed teams and cleared slots actually disappear; the plugin relies on
 * the returned list being complete, not a merge.
 *
 * @param {D1Database} db
 * @param {string} eventId
 * @param {unknown} rawTeams
 * @returns {Promise<{ ok: boolean, errors?: string[], teams?: object[] }>}
 */
export async function saveSeasonalTeams(db, eventId, rawTeams) {
  const { teams, errors } = normalizeTeams(rawTeams);
  if (errors.length) return { ok: false, errors };

  await ensureSeasonalTeamsTable(db);
  const statements = [db.prepare('DELETE FROM seasonal_teams WHERE event_id = ?').bind(eventId)];

  for (const team of teams) {
    statements.push(
      db
        .prepare(
          `INSERT INTO seasonal_teams (event_id, slot, key, name, color, members_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
        )
        .bind(eventId, team.slot, team.key, team.name, team.color, JSON.stringify(team.members)),
    );
  }

  await db.batch(statements);
  return { ok: true, teams };
}
