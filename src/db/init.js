/**
 * Database Initialization
 *
 * Idempotent schema setup for the worker's D1 databases. Every statement uses
 * `CREATE TABLE IF NOT EXISTS` plus guarded `ALTER TABLE` migrations (each wrapped so a
 * duplicate-column error is a safe no-op), so these can run on every request cheaply.
 */

/**
 * Initialize the auth/RBAC tables (users, sessions, roles, permissions, resources, logs).
 *
 * @param {D1Database} db - The AUTH_DB binding.
 * @returns {Promise<void>} Resolves once all tables exist.
 */
export async function initAuthTables(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, discord_id TEXT UNIQUE NOT NULL, username TEXT, global_name TEXT, avatar TEXT, rsn TEXT, notes TEXT, is_banned INTEGER DEFAULT 0, ban_reason TEXT, first_login_at TEXT, last_login_at TEXT, login_count INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, discord_id TEXT NOT NULL, token_hash TEXT NOT NULL, user_agent TEXT, ip_address TEXT, expires_at TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS rbac_roles (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT, color TEXT DEFAULT '#808080', priority INTEGER DEFAULT 0, is_default INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS rbac_permissions (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT, category TEXT DEFAULT 'general', created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS rbac_role_permissions (role_id TEXT NOT NULL, permission_id TEXT NOT NULL, PRIMARY KEY (role_id, permission_id))`,
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS rbac_user_roles (discord_id TEXT NOT NULL, role_id TEXT NOT NULL, granted_by TEXT, granted_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (discord_id, role_id))`,
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS rbac_resources (id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL, identifier TEXT NOT NULL, description TEXT, parent_id TEXT, is_public INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1, require_all INTEGER DEFAULT 1, auto_registered INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS rbac_resource_permissions (resource_id TEXT NOT NULL, permission_id TEXT NOT NULL, PRIMARY KEY (resource_id, permission_id))`,
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS activity_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, discord_id TEXT, discord_username TEXT, action TEXT NOT NULL, details TEXT, ip_address TEXT, user_agent TEXT, timestamp TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();
  // Older AUTH_DB copies used `created_at` instead of `timestamp`. Audit routes ORDER BY timestamp.
  try {
    await db.prepare(`ALTER TABLE activity_logs RENAME COLUMN created_at TO timestamp`).run();
  } catch (e) {
    /* already renamed or no created_at */
  }
  try {
    await db
      .prepare(`ALTER TABLE activity_logs ADD COLUMN timestamp TEXT DEFAULT CURRENT_TIMESTAMP`)
      .run();
  } catch (e) {
    /* Column already exists */
  }

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, count INTEGER DEFAULT 1, expires_at INTEGER)`,
    )
    .run();
}

/**
 * Seed Iron Forged clan RBAC defaults so membership sync roles can open /profile
 * and staff team roles are assignable in User Management.
 *
 * Profile resource ACL requires the `ironforged_member` *permission* (not a role).
 * Idempotent.
 *
 * @param {D1Database} db - The AUTH_DB binding.
 * @returns {Promise<void>}
 */
export async function seedIronforgedRbacDefaults(db) {
  await db
    .prepare(
      `INSERT OR IGNORE INTO rbac_permissions (id, name, description, category) VALUES
        ('ironforged_member', 'ironforged_member', 'Basic Iron Forged clan member access', 'ironforged'),
        ('is_events_team_member', 'is_events_team_member', 'Access Events Team tools', 'events'),
        ('is_seasonal_team_member', 'is_seasonal_team_member', 'Access Seasonal Team tools', 'seasonal')`,
    )
    .run();

  await db
    .prepare(
      `INSERT OR IGNORE INTO rbac_roles (id, name, description, color, priority, is_default) VALUES
        ('member', 'Member', 'Basic clan member access', '#6b7280', 0, 1),
        ('prospect', 'Prospect', 'Trial / prospect clan member', '#a8a29e', 0, 0),
        ('staff', 'Staff', 'Clan staff rank', '#f59e0b', 10, 0),
        ('brigadier', 'Brigadier', 'Brigadier staff rank', '#f97316', 12, 0),
        ('admirals', 'Admirals', 'Admiral staff rank', '#ea580c', 13, 0),
        ('marshal', 'Marshal', 'Marshal staff rank', '#ea580c', 14, 0),
        ('owners', 'Owners', 'Clan ownership rank', '#dc2626', 16, 0),
        ('events_team', 'Events Team', 'Events team workspace access', '#0097bd', 9, 0),
        ('discord_team', 'Discord Team', 'Discord team workspace access', '#5865f2', 9, 0),
        ('recruitment_team', 'Recruitment Team', 'Recruitment team workspace access', '#22c55e', 9, 0),
        ('pvm_mentor_team', 'PvM Mentor Team', 'PvM mentor team workspace access', '#a855f7', 9, 0),
        ('seasonal_team', 'Seasonal Team', 'Seasonal team workspace access', '#e24f12', 9, 0),
        ('developer', 'Developer', 'Web / DevOps access (app-managed; not IF-synced)', '#8b5cf6', 30, 0),
        ('super_admin', 'Super Admin', 'Full system access (app-managed; not IF-synced)', '#ef4444', 100, 0)`,
    )
    .run();

  // Retire legacy role ids if they reappear. Migrate assignments, then drop the roles.
  await db
    .prepare(
      `INSERT OR IGNORE INTO rbac_user_roles (discord_id, role_id, granted_by, granted_at)
       SELECT discord_id, 'events_team', COALESCE(granted_by, 'legacy-migrate'), COALESCE(granted_at, datetime('now'))
       FROM rbac_user_roles WHERE role_id IN ('events-team-member', 'event_team_leadership')`,
    )
    .run();
  await db
    .prepare(
      `INSERT OR IGNORE INTO rbac_user_roles (discord_id, role_id, granted_by, granted_at)
       SELECT discord_id, 'member', COALESCE(granted_by, 'legacy-migrate'), COALESCE(granted_at, datetime('now'))
       FROM rbac_user_roles WHERE role_id = 'ironforged_member'`,
    )
    .run();
  for (const legacyRoleId of [
    'events-team-member',
    'ironforged_member',
    'event_team_leadership',
    'event_participant',
  ]) {
    await db.prepare('DELETE FROM rbac_user_roles WHERE role_id = ?').bind(legacyRoleId).run();
    await db
      .prepare('DELETE FROM rbac_role_permissions WHERE role_id = ?')
      .bind(legacyRoleId)
      .run();
    await db.prepare('DELETE FROM rbac_roles WHERE id = ?').bind(legacyRoleId).run();
  }

  // Clan access roles → permission used by page:ironforged:/profile
  const clanRoles = [
    'member',
    'prospect',
    'staff',
    'brigadier',
    'admirals',
    'marshal',
    'owners',
    'developer',
  ];
  for (const roleId of clanRoles) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO rbac_role_permissions (role_id, permission_id) VALUES (?, 'ironforged_member')`,
      )
      .bind(roleId)
      .run();
  }

  // Events team flag used by AuthContext / sesh sync (in addition to role-name matching).
  await db
    .prepare(
      `INSERT OR IGNORE INTO rbac_role_permissions (role_id, permission_id)
       VALUES ('events_team', 'is_events_team_member')`,
    )
    .run();
  await db
    .prepare(
      `INSERT OR IGNORE INTO rbac_role_permissions (role_id, permission_id)
       VALUES ('seasonal_team', 'is_seasonal_team_member')`,
    )
    .run();

  // Attendance (Cruddy) write access for events team + staff ranks that run the parser.
  await db
    .prepare(
      `INSERT OR IGNORE INTO rbac_permissions (id, name, description, category) VALUES
        ('view_cruddy', 'view_cruddy', 'View attendance / Cruddy panel', 'events'),
        ('edit_cruddy', 'edit_cruddy', 'Edit attendance / Cruddy panel', 'events')`,
    )
    .run();
  for (const roleId of [
    'events_team',
    'staff',
    'brigadier',
    'admirals',
    'marshal',
    'owners',
    'developer',
    'super_admin',
  ]) {
    for (const permissionId of ['view_cruddy', 'edit_cruddy']) {
      await db
        .prepare(
          `INSERT OR IGNORE INTO rbac_role_permissions (role_id, permission_id) VALUES (?, ?)`,
        )
        .bind(roleId, permissionId)
        .run();
    }
  }

  // App-only admin / web-dev roles — never granted or revoked by IF membership sync.
  const developerPerms = [
    'view_dashboard',
    'view_docs',
    'view_cruddy',
    'edit_cruddy',
    'view_events',
    'join_events',
    'is_events_team_member',
    'is_seasonal_team_member',
    'view_events_admin',
    'manage_events',
    'view_bingo',
    'join_bingo',
    'view_bingo_admin',
    'manage_bingo',
    'view_admin',
    'view_devops',
    'deploy_staging',
    'view_architecture',
    'view_osrs',
    'manage_osrs',
    'ironforged_member',
    'manage_users',
  ];
  for (const permissionId of developerPerms) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO rbac_permissions (id, name, description, category)
         VALUES (?, ?, ?, 'admin')`,
      )
      .bind(permissionId, permissionId, permissionId)
      .run();
    await db
      .prepare(
        `INSERT OR IGNORE INTO rbac_role_permissions (role_id, permission_id) VALUES ('developer', ?)`,
      )
      .bind(permissionId)
      .run();
  }
  await db
    .prepare(
      `INSERT OR IGNORE INTO rbac_role_permissions (role_id, permission_id)
       SELECT 'super_admin', id FROM rbac_permissions`,
    )
    .run();

  await db
    .prepare(
      `INSERT OR IGNORE INTO rbac_resources
        (id, type, name, identifier, description, is_public, is_active)
       VALUES
        ('page:ironforged:/', 'page', 'Home', '/', 'Iron Forged landing page', 1, 1),
        ('page:ironforged:/profile', 'page', 'Profile', '/profile', 'User clan profile', 0, 1),
        ('page:ironforged:/events', 'page', 'Events Calendar', '/events', 'Clan events calendar', 1, 1),
        ('page:ironforged:/news', 'page', 'News', '/news', 'Clan news and updates', 1, 1)`,
    )
    .run();

  await db
    .prepare(
      `INSERT OR IGNORE INTO rbac_resource_permissions (resource_id, permission_id)
       VALUES ('page:ironforged:/profile', 'ironforged_member')`,
    )
    .run();
}

/**
 * Initialize the clan tables (members, rank config, sesh author map, and the full
 * seasonal-event schema) and run their guarded column migrations.
 *
 * @param {D1Database} db - The EVENT_TRACK_DB binding.
 * @returns {Promise<void>} Resolves once all tables and migrations are applied.
 */
export async function initClanTables(db) {
  // Forge Heat: one row per day, ninety days kept, plus when each member's
  // RuneProfile first appeared so a first history upload cannot flood a day.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS forge_heat (date TEXT PRIMARY KEY, heat REAL NOT NULL, raw REAL, participation REAL, effort REAL, achievements REAL, active_members INTEGER, runeprofile_members INTEGER, participants INTEGER, capped_hours REAL, capped_points REAL, stage TEXT, stale INTEGER DEFAULT 0, failures INTEGER DEFAULT 0, sparks TEXT, updated_at TEXT)`,
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS forge_heat_member_seen (rsn TEXT PRIMARY KEY, first_seen_at TEXT NOT NULL)`,
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS clan_members (id INTEGER PRIMARY KEY AUTOINCREMENT, discord_id TEXT UNIQUE, rsn TEXT NOT NULL, display_name TEXT, join_date TEXT, rank TEXT, notes TEXT, is_active INTEGER DEFAULT 1, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();

  // Migration: add is_active column to clan_members if it doesn't exist
  try {
    await db.prepare(`ALTER TABLE clan_members ADD COLUMN is_active INTEGER DEFAULT 1`).run();
  } catch (e) {
    /* Column already exists */
  }

  // Clan points are sourced from the Iron Forged API mirror — drop the legacy local scorer table.
  try {
    await db.prepare(`DROP TABLE IF EXISTS clan_point_config`).run();
  } catch (e) {
    /* ignore */
  }

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS clan_rank_config (id INTEGER PRIMARY KEY AUTOINCREMENT, rank_name TEXT NOT NULL UNIQUE, display_name TEXT, min_points INTEGER NOT NULL, color TEXT, icon TEXT, xp_required INTEGER, sort_order INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();
  try {
    await db.prepare(`ALTER TABLE clan_rank_config ADD COLUMN xp_required INTEGER`).run();
  } catch (e) {
    /* Column already exists */
  }

  // Curated Discord ID -> display name overrides for sesh event hosts. The base
  // name map is derived from the auth users DB; this table only stores intentional
  // overrides. (No `rsn` column — prod never had one, and selecting it previously
  // crashed the /sesh-author-map endpoint.)
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS sesh_author_map (discord_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();

  // Generic key/value store for site-wide settings editable from the Web Admin console
  // (e.g. the member suggestion-box Discord webhook URL). Keeps low-churn global config out of
  // per-event columns and out of redeploy-only Worker secrets.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS clan_app_config (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();

  // Clan Skills XP race: singleton start timestamp (admin-configured). The clan is treated as one
  // OSRS player by summing member skill XP gained since start_at. Per-member rows are filled by
  // runClanXpRaceCron in paced batches; GET /clan/xp-race only reads the published snapshot.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS clan_xp_race_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    start_at TEXT NOT NULL,
    xp_scale REAL NOT NULL DEFAULT 1,
    visibility_scope TEXT NOT NULL DEFAULT 'admiral',
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_by TEXT
  )`,
    )
    .run();
  try {
    await db
      .prepare(`ALTER TABLE clan_xp_race_config ADD COLUMN xp_scale REAL NOT NULL DEFAULT 1`)
      .run();
  } catch (e) {
    /* Column already exists */
  }
  try {
    await db
      .prepare(
        `ALTER TABLE clan_xp_race_config ADD COLUMN visibility_scope TEXT NOT NULL DEFAULT 'admiral'`,
      )
      .run();
  } catch (e) {
    /* Column already exists */
  }
  // When completion was *observed* by the sync, not when the last XP was actually earned.
  try {
    await db.prepare(`ALTER TABLE clan_xp_race_config ADD COLUMN ended_at TEXT`).run();
  } catch (e) {
    /* Column already exists */
  }
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS clan_xp_race_member_xp (
    rsn_key TEXT NOT NULL,
    start_at TEXT NOT NULL,
    rsn TEXT NOT NULL,
    skills_json TEXT NOT NULL,
    counted_skills_json TEXT NOT NULL DEFAULT '{}',
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (rsn_key, start_at)
  )`,
    )
    .run();
  try {
    await db
      .prepare(
        `ALTER TABLE clan_xp_race_member_xp ADD COLUMN counted_skills_json TEXT NOT NULL DEFAULT '{}'`,
      )
      .run();
  } catch (e) {
    /* Column already exists */
  }
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_clan_xp_race_member_xp_start ON clan_xp_race_member_xp(start_at)`,
    )
    .run();
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS clan_xp_race_bulk_staging (
    rsn_key TEXT PRIMARY KEY,
    start_at TEXT NOT NULL,
    rsn TEXT NOT NULL,
    skills_json TEXT NOT NULL
  )`,
    )
    .run();

  // Member-submitted suggestions (from the subtle profile-menu "Suggestion Box"). Archived here
  // for history/triage in addition to being relayed to Discord. `is_anonymous` hides the
  // submitter identity from the Discord post and from any staff-facing listing.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS clan_suggestions (id TEXT PRIMARY KEY, discord_id TEXT, rsn TEXT, category TEXT, message TEXT NOT NULL, is_anonymous INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();

  // Durable mirror of Google Sheets gviz CSV reads. Keyed by the exact gviz URL (which encodes
  // sheet id + tab + range). Request reads serve from this mirror so they never block on Google;
  // a scheduled cron (see runSheetMirrorCron) refreshes every recently-requested row from Google.
  // `last_requested_at` lets the cron refresh only tabs that are actually in use, and prune stale
  // ones. `fetched_at` is the epoch-ms of the last successful pull from Google.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS sheet_cache (cache_key TEXT PRIMARY KEY, csv TEXT NOT NULL, fetched_at INTEGER NOT NULL DEFAULT 0, last_requested_at INTEGER NOT NULL DEFAULT 0)`,
    )
    .run();
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_sheet_cache_last_requested ON sheet_cache(last_requested_at)`,
    )
    .run();

  // Seasonal Event (Titan vs Titan)
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS seasonal_events (id TEXT PRIMARY KEY, name TEXT NOT NULL, starts_at TEXT NOT NULL, ends_at TEXT NOT NULL, titan_max_hp INTEGER NOT NULL DEFAULT 1000000, team_a_hp INTEGER NOT NULL DEFAULT 1000000, team_b_hp INTEGER NOT NULL DEFAULT 1000000, team_a_damage REAL NOT NULL DEFAULT 0, team_b_damage REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'draft', daily_damage_cap_per_player REAL, repeat_diminishing_json TEXT, captains_per_team INTEGER NOT NULL DEFAULT 0, enable_greenlog_bonus INTEGER NOT NULL DEFAULT 0, greenlog_default_bonus_damage REAL NOT NULL DEFAULT 5000, plugin_keyword TEXT NOT NULL DEFAULT 'if_event_list_rl_v1', seasonal_visibility_scope TEXT NOT NULL DEFAULT 'member', sheet_id TEXT, sheet_tab_scoreboard TEXT, sheet_tab_plugin_submissions TEXT, sheet_tab_manual_submissions TEXT, sheet_tab_event_config TEXT, sheet_tab_drop_values TEXT, sheet_tab_greenlog_requirements TEXT, sheet_write_webhook TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();

  // Seasonal event migrations (safe no-op if column already exists)
  try {
    await db
      .prepare(
        `ALTER TABLE seasonal_events ADD COLUMN captains_per_team INTEGER NOT NULL DEFAULT 0`,
      )
      .run();
  } catch (e) {
    /* Column already exists */
  }
  try {
    await db
      .prepare(
        `ALTER TABLE seasonal_events ADD COLUMN enable_greenlog_bonus INTEGER NOT NULL DEFAULT 0`,
      )
      .run();
  } catch (e) {
    /* Column already exists */
  }
  try {
    await db
      .prepare(
        `ALTER TABLE seasonal_events ADD COLUMN greenlog_default_bonus_damage REAL NOT NULL DEFAULT 5000`,
      )
      .run();
  } catch (e) {
    /* Column already exists */
  }
  try {
    await db
      .prepare(
        `ALTER TABLE seasonal_events ADD COLUMN plugin_keyword TEXT NOT NULL DEFAULT 'if_event_list_rl_v1'`,
      )
      .run();
  } catch (e) {
    /* Column already exists */
  }
  try {
    await db
      .prepare(
        `ALTER TABLE seasonal_events ADD COLUMN seasonal_visibility_scope TEXT NOT NULL DEFAULT 'member'`,
      )
      .run();
  } catch (e) {
    /* Column already exists */
  }
  try {
    await db.prepare(`ALTER TABLE seasonal_events ADD COLUMN sheet_id TEXT`).run();
  } catch (e) {
    /* Column already exists */
  }
  try {
    await db.prepare(`ALTER TABLE seasonal_events ADD COLUMN sheet_tab_scoreboard TEXT`).run();
  } catch (e) {
    /* Column already exists */
  }
  try {
    await db
      .prepare(`ALTER TABLE seasonal_events ADD COLUMN sheet_tab_plugin_submissions TEXT`)
      .run();
  } catch (e) {
    /* Column already exists */
  }
  try {
    await db
      .prepare(`ALTER TABLE seasonal_events ADD COLUMN sheet_tab_manual_submissions TEXT`)
      .run();
  } catch (e) {
    /* Column already exists */
  }
  try {
    await db.prepare(`ALTER TABLE seasonal_events ADD COLUMN sheet_tab_event_config TEXT`).run();
  } catch (e) {
    /* Column already exists */
  }
  try {
    await db.prepare(`ALTER TABLE seasonal_events ADD COLUMN sheet_tab_drop_values TEXT`).run();
  } catch (e) {
    /* Column already exists */
  }
  try {
    await db
      .prepare(`ALTER TABLE seasonal_events ADD COLUMN sheet_tab_greenlog_requirements TEXT`)
      .run();
  } catch (e) {
    /* Column already exists */
  }
  try {
    await db.prepare(`ALTER TABLE seasonal_events ADD COLUMN sheet_write_webhook TEXT`).run();
  } catch (e) {
    /* Column already exists */
  }
  // Where member "Submit Drop" submissions are routed: 'discord' | 'sheet' | 'api'.
  try {
    await db
      .prepare(
        `ALTER TABLE seasonal_events ADD COLUMN seasonal_submission_target TEXT NOT NULL DEFAULT 'discord'`,
      )
      .run();
  } catch (e) {
    /* Column already exists */
  }
  // Per-destination submission URLs, configurable from the seasonal settings UI (kept distinct
  // from sheet_write_webhook, which is the separate scoreboard/submissions write-back webhook).
  try {
    await db.prepare(`ALTER TABLE seasonal_events ADD COLUMN drop_discord_webhook_url TEXT`).run();
  } catch (e) {
    /* Column already exists */
  }
  try {
    await db.prepare(`ALTER TABLE seasonal_events ADD COLUMN drop_sheet_webhook_url TEXT`).run();
  } catch (e) {
    /* Column already exists */
  }
  try {
    await db.prepare(`ALTER TABLE seasonal_events ADD COLUMN drop_api_url TEXT`).run();
  } catch (e) {
    /* Column already exists */
  }
  // Optional audit webhook that receives a Discord embed for EVERY Submit Drop attempt
  // (success or failure), independent of the primary destination above.
  try {
    await db.prepare(`ALTER TABLE seasonal_events ADD COLUMN drop_log_webhook_url TEXT`).run();
  } catch (e) {
    /* Column already exists */
  }

  // Legacy D1 damage-engine satellite tables (teams, captain abilities, greenlog, milestones,
  // ingest keys, D1 submissions/uniques/manual entries, drop_values) were removed. Live seasonal
  // is sheet-driven via sheet_cache + seasonal_events; see scripts/drop-unused-seasonal-tables.sql.

  // Staff-published team roster synced by the RuneLite plugin (GET /plugins/seasonal/teams).
  // One row per team slot; members are a JSON array of RSNs. Capped at 16 slots in application
  // code because that is the plugin's hard limit — see lib/seasonalTeams.js.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS seasonal_teams (event_id TEXT NOT NULL, slot INTEGER NOT NULL, key TEXT, name TEXT, color TEXT, members_json TEXT NOT NULL DEFAULT '[]', updated_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (event_id, slot))`,
    )
    .run();

  // Lightweight archive for member Submit Drop submissions. The Google Sheet is the source of
  // truth (manually maintained); this table just retains a durable record of each drop the site
  // relayed to Discord — RSN/Team/Boss plus the R2 screenshot URL — for later reference.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS seasonal_drop_submissions (id TEXT PRIMARY KEY, rsn TEXT NOT NULL, team TEXT NOT NULL, boss TEXT NOT NULL, screenshot_url TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();
  // The submit form now collects the specific item and free-form notes (RSN/team were dropped).
  try {
    await db.prepare(`ALTER TABLE seasonal_drop_submissions ADD COLUMN item TEXT`).run();
  } catch (e) {
    /* Column already exists */
  }
  try {
    await db.prepare(`ALTER TABLE seasonal_drop_submissions ADD COLUMN notes TEXT`).run();
  } catch (e) {
    /* Column already exists */
  }

  // Notable-drop inbox — source of truth for plugin/web submits. Events claim rows later.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS drop_inbox (
        id TEXT PRIMARY KEY,
        rsn TEXT NOT NULL,
        boss TEXT NOT NULL,
        item TEXT NOT NULL,
        notes TEXT,
        data_json TEXT,
        screenshot_url TEXT,
        client TEXT,
        source TEXT NOT NULL DEFAULT 'plugin',
        submitted_by TEXT,
        submitted_by_discord_id TEXT,
        reviewed_status TEXT NOT NULL DEFAULT 'pending',
        reviewed_by TEXT,
        reviewed_at TEXT,
        review_note TEXT,
        event_id TEXT,
        created_at TEXT NOT NULL
      )`,
    )
    .run();
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_drop_inbox_status_created ON drop_inbox(reviewed_status, created_at)`,
    )
    .run();
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_drop_inbox_created ON drop_inbox(created_at)`)
    .run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_drop_inbox_rsn ON drop_inbox(rsn)`).run();
  // Delve Bingo: per-team tile claims hang off drop_inbox; one open (pending/approved) claim per tile.
  for (const col of [
    'team_slot INTEGER',
    'delve_task_id TEXT',
    'delve_pet INTEGER NOT NULL DEFAULT 0',
  ]) {
    try {
      await db.prepare(`ALTER TABLE drop_inbox ADD COLUMN ${col}`).run();
    } catch (e) {
      /* Column already exists */
    }
  }
  await db
    .prepare(
      // Multi-count tiles allow several open claims per tile; the claim route enforces the cap.
      'DROP INDEX IF EXISTS idx_drop_inbox_delve_open',
    )
    .run();
  // Every Delve board load counts one team's claims; without this it walks every pending/approved drop.
  await db
    .prepare(
      'CREATE INDEX IF NOT EXISTS idx_drop_inbox_delve_team ON drop_inbox(event_id, team_slot, delve_task_id)',
    )
    .run();
  try {
    await db.prepare(`ALTER TABLE seasonal_events ADD COLUMN event_type TEXT`).run();
  } catch (e) {
    /* Column already exists */
  }
  // Delve board size per event; null means the 9 x 15 default.
  for (const col of ['board_rows INTEGER', 'board_cols INTEGER']) {
    try {
      await db.prepare(`ALTER TABLE seasonal_events ADD COLUMN ${col}`).run();
    } catch (e) {
      /* Column already exists */
    }
  }
  // Website sign-ups: window and entry cost per event (cost null = 50000 ingots).
  for (const col of [
    'signups_open_at TEXT',
    'signups_close_at TEXT',
    'entry_cost_ingots INTEGER',
  ]) {
    try {
      await db.prepare(`ALTER TABLE seasonal_events ADD COLUMN ${col}`).run();
    } catch (e) {
      /* Column already exists */
    }
  }
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS seasonal_signups (event_id TEXT, discord_id TEXT, rsn TEXT NOT NULL, rsn_key TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (event_id, discord_id))`,
    )
    .run();
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS seasonal_signup_groups (id TEXT PRIMARY KEY, event_id TEXT NOT NULL, leader_discord_id TEXT NOT NULL, created_at TEXT NOT NULL)`,
    )
    .run();
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS seasonal_signup_members (group_id TEXT NOT NULL, event_id TEXT NOT NULL, rsn_key TEXT NOT NULL, rsn TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('leader','accepted','pending','declined')), invited_at TEXT NOT NULL, answered_at TEXT, PRIMARY KEY (group_id, rsn_key))`,
    )
    .run();
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_signup_members_event_rsn ON seasonal_signup_members(event_id, rsn_key)`,
    )
    .run();
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS delve_tasks (id TEXT PRIMARY KEY, event_id TEXT NOT NULL, row_index INTEGER NOT NULL, title TEXT NOT NULL, description TEXT, proof_hint TEXT, required_count INTEGER NOT NULL DEFAULT 1, position INTEGER NOT NULL DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();
  try {
    await db
      .prepare(`ALTER TABLE delve_tasks ADD COLUMN required_count INTEGER NOT NULL DEFAULT 1`)
      .run();
  } catch (e) {
    /* Column already exists */
  }
  try {
    await db
      .prepare(`ALTER TABLE delve_tasks ADD COLUMN position INTEGER NOT NULL DEFAULT 0`)
      .run();
  } catch (e) {
    /* Column already exists */
  }
  // OSRS item whose icon the tile shows (website via the R2 icon mirror; RuneLite from its own cache).
  try {
    await db.prepare(`ALTER TABLE delve_tasks ADD COLUMN item_id INTEGER`).run();
  } catch (e) {
    /* Column already exists */
  }
  // Rows listed here keep the task order for every team instead of shuffling (absent = shuffle).
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS delve_rows (event_id TEXT NOT NULL, row_index INTEGER NOT NULL, shuffle INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (event_id, row_index))`,
    )
    .run();
  // Homepage slider photos (Events Team brigadier+ manage them; staff route: /clan/homepage-slides).
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS homepage_slides (id TEXT PRIMARY KEY, image_url TEXT NOT NULL, r2_key TEXT, caption TEXT, position INTEGER NOT NULL, hidden INTEGER NOT NULL DEFAULT 0, created_by TEXT, created_at TEXT, updated_at TEXT)`,
    )
    .run();
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_delve_tasks_event ON delve_tasks(event_id, row_index)`)
    .run();
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS delve_boards (event_id TEXT NOT NULL, team_slot INTEGER NOT NULL, row_index INTEGER NOT NULL, col_index INTEGER NOT NULL, task_id TEXT NOT NULL, PRIMARY KEY (event_id, team_slot, row_index, col_index))`,
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS drop_catalog (
        id TEXT PRIMARY KEY,
        boss TEXT NOT NULL,
        item TEXT NOT NULL,
        boss_key TEXT NOT NULL,
        item_key TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        base_damage REAL,
        available_at REAL,
        item_image_url TEXT,
        item_id INTEGER,
        source TEXT NOT NULL DEFAULT 'manual',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(boss_key, item_key)
      )`,
    )
    .run();
  await db
    .prepare('ALTER TABLE drop_catalog ADD COLUMN item_id INTEGER')
    .run()
    .catch(() => null);
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_drop_catalog_enabled ON drop_catalog(enabled)`)
    .run();
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_drop_catalog_boss ON drop_catalog(boss_key)`)
    .run();

  // Iron Forged API mirror (mithril/runite) — filled by runIronforgedMirrorCron.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ironforged_members (
    id TEXT PRIMARY KEY,
    discord_id TEXT,
    nickname TEXT NOT NULL,
    rsn_key TEXT NOT NULL,
    role TEXT,
    rank TEXT,
    joined_date TEXT,
    is_booster INTEGER NOT NULL DEFAULT 0,
    is_prospect INTEGER NOT NULL DEFAULT 0,
    is_blacklisted INTEGER NOT NULL DEFAULT 0,
    is_banned INTEGER NOT NULL DEFAULT 0,
    synced_at TEXT NOT NULL,
    raw_json TEXT
  )`,
    )
    .run();
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_ironforged_members_discord ON ironforged_members(discord_id)`,
    )
    .run();
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_ironforged_members_rsn ON ironforged_members(rsn_key)`)
    .run();
  // Also created by ensureIronforgedMirrorTables; here so the sign-ups "Update" route never meets a missing table.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ironforged_ingot_priority (member_id TEXT PRIMARY KEY, requested_at TEXT NOT NULL)`,
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ironforged_scores (
    rsn_key TEXT PRIMARY KEY,
    player_name TEXT NOT NULL,
    discord_id TEXT,
    member_id TEXT,
    total_points INTEGER,
    rank TEXT,
    synced_at TEXT NOT NULL,
    raw_json TEXT
  )`,
    )
    .run();
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_ironforged_scores_discord ON ironforged_scores(discord_id)`,
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ironforged_score_breakdowns (
    rsn_key TEXT PRIMARY KEY,
    player_name TEXT NOT NULL,
    discord_id TEXT,
    member_id TEXT,
    total_points INTEGER,
    rank TEXT,
    breakdown_json TEXT NOT NULL,
    synced_at TEXT NOT NULL
  )`,
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ironforged_ingots (
    member_id TEXT PRIMARY KEY,
    discord_id TEXT,
    nickname TEXT,
    ingots INTEGER NOT NULL DEFAULT 0,
    synced_at TEXT NOT NULL,
    raw_json TEXT
  )`,
    )
    .run();
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_ironforged_ingots_discord ON ironforged_ingots(discord_id)`,
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ironforged_sync_state (
    job TEXT PRIMARY KEY,
    cursor TEXT,
    last_run_at TEXT,
    last_ok_at TEXT,
    last_error TEXT,
    last_request_id TEXT,
    stats_json TEXT
  )`,
    )
    .run();
}

/**
 * Initialize the OSRS automation tables (rules, state, logs, watchlist).
 *
 * @param {D1Database} db - The EVENT_TRACK_DB binding.
 * @returns {Promise<void>} Resolves once all tables exist.
 */
export async function initOsrsTables(db) {
  // Rules + logs only — osrs_state / osrs_watchlist were never wired and were dropped.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS osrs_rules (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT, source TEXT NOT NULL, trigger_type TEXT NOT NULL, trigger_config TEXT, action_type TEXT NOT NULL, action_config TEXT, is_enabled INTEGER DEFAULT 1, last_triggered TEXT, trigger_count INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS osrs_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, rule_id INTEGER, rule_name TEXT, source TEXT, trigger_type TEXT, trigger_data TEXT, action_type TEXT, action_result TEXT, success INTEGER DEFAULT 1, error_message TEXT, executed_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();
}

/**
 * Initialize the attendance table.
 *
 * @param {D1Database} db - The ATTENDANCE_DB binding.
 * @returns {Promise<void>} Resolves once the table exists.
 */
export async function initAttendanceTables(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS attendance (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        event TEXT,
        date TEXT NOT NULL,
        host TEXT,
        recorded_at TEXT DEFAULT CURRENT_TIMESTAMP,
        recorded_by TEXT
      )`,
    )
    .run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_attendance_name ON attendance(name)`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance(date)`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_attendance_event ON attendance(event)`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_attendance_host ON attendance(host)`).run();
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_attendance_name_date ON attendance(name, date)`)
    .run();

  // Cursor + last-run summary for WOM name-change → attendance sync cron.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS attendance_name_sync_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        "offset" INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT,
        last_applied_json TEXT,
        last_error TEXT,
        roster_json TEXT
      )`,
    )
    .run();
  try {
    await db.prepare(`ALTER TABLE attendance_name_sync_state ADD COLUMN roster_json TEXT`).run();
  } catch {
    // Column already exists.
  }
  await db
    .prepare(
      `INSERT OR IGNORE INTO attendance_name_sync_state (id, "offset", updated_at)
       VALUES (1, 0, NULL)`,
    )
    .run();
}

/**
 * Initialize every table across all bound databases (auth + clan + OSRS + attendance),
 * skipping any database whose binding is absent.
 *
 * @param {object} env - Worker environment with database bindings (AUTH_DB, EVENT_TRACK_DB, ATTENDANCE_DB).
 * @returns {Promise<void>} Resolves once all present databases are initialized.
 */
export async function initAllTables(env) {
  if (env.AUTH_DB) {
    await initAuthTables(env.AUTH_DB);
    await seedIronforgedRbacDefaults(env.AUTH_DB);
  }
  if (env.EVENT_TRACK_DB) {
    await initClanTables(env.EVENT_TRACK_DB);
    await initOsrsTables(env.EVENT_TRACK_DB);
  }
  if (env.ATTENDANCE_DB) {
    await initAttendanceTables(env.ATTENDANCE_DB);
  }
}
