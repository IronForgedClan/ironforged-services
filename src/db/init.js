/**
 * Schema for the Worker's three D1 databases, grouped by database and then by area.
 * Routes call these on first use; every statement is idempotent (`IF NOT EXISTS`, guarded
 * `ALTER TABLE`, `INSERT OR IGNORE`), so running them on every cold start is cheap and safe.
 */

/**
 * Adds a column to a table created before the column existed. On a database that already has
 * it, SQLite throws "duplicate column", which is the expected no-op.
 *
 * @param {D1Database} db
 * @param {string} table
 * @param {string} column - Column definition, e.g. `notes TEXT`.
 */
async function addColumn(db, table, column) {
  try {
    await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column}`).run();
  } catch {
    // Column already exists.
  }
}

// ---------------------------------------------------------------------------------------------
// AUTH_DB: users, sessions, RBAC, audit log
// ---------------------------------------------------------------------------------------------

/**
 * Creates the AUTH_DB tables.
 *
 * @param {D1Database} db - The AUTH_DB binding.
 * @returns {Promise<void>}
 */
export async function initAuthTables(db) {
  // --- Users and sessions ---

  // One row per Discord account that has logged in. Read by getUser on every authenticated request.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        discord_id TEXT UNIQUE NOT NULL,
        username TEXT,
        global_name TEXT,
        avatar TEXT,
        rsn TEXT,
        notes TEXT,
        is_banned INTEGER DEFAULT 0,
        ban_reason TEXT,
        first_login_at TEXT,
        last_login_at TEXT,
        login_count INTEGER DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`,
    )
    .run();

  // One row per login; getUser checks the JWT's session id is here and unexpired. Logout deletes it.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, discord_id TEXT NOT NULL, token_hash TEXT NOT NULL, user_agent TEXT, ip_address TEXT, expires_at TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();

  // --- RBAC ---

  // Roles a user can hold (seeded below; most are granted by the Iron Forged membership sync).
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS rbac_roles (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT, color TEXT DEFAULT '#808080', priority INTEGER DEFAULT 0, is_default INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();

  // Permission names the routes check (utils/auth.js) and the staff user admin lists.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS rbac_permissions (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT, category TEXT DEFAULT 'general', created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();

  // Which permissions each role grants.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS rbac_role_permissions (role_id TEXT NOT NULL, permission_id TEXT NOT NULL, PRIMARY KEY (role_id, permission_id))`,
    )
    .run();

  // Which roles each user holds.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS rbac_user_roles (discord_id TEXT NOT NULL, role_id TEXT NOT NULL, granted_by TEXT, granted_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (discord_id, role_id))`,
    )
    .run();

  // Site pages with an access rule; the /auth access checks in routes/auth/session.js read them.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS rbac_resources (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        name TEXT NOT NULL,
        identifier TEXT NOT NULL,
        description TEXT,
        is_public INTEGER DEFAULT 0,
        is_active INTEGER DEFAULT 1,
        require_all INTEGER DEFAULT 1,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`,
    )
    .run();

  // Permissions a resource requires (all of them, or any one, per rbac_resources.require_all).
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS rbac_resource_permissions (resource_id TEXT NOT NULL, permission_id TEXT NOT NULL, PRIMARY KEY (resource_id, permission_id))`,
    )
    .run();

  // --- Audit and rate limiting ---

  // Audit trail written by logActivity / lib/audit.js (staff actions, crons, client beacons).
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS activity_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, discord_id TEXT, discord_username TEXT, action TEXT NOT NULL, details TEXT, ip_address TEXT, user_agent TEXT, timestamp TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();
  // Older copies of this database named the column `created_at`.
  try {
    await db.prepare(`ALTER TABLE activity_logs RENAME COLUMN created_at TO timestamp`).run();
  } catch {
    // Already renamed, or never had created_at.
  }
  await addColumn(db, 'activity_logs', 'timestamp TEXT DEFAULT CURRENT_TIMESTAMP');

  // Request counters per key with an expiry, used by the rate limiter in utils/auth.js.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, count INTEGER DEFAULT 1, expires_at INTEGER)`,
    )
    .run();
}

/**
 * Seeds the Iron Forged roles, permissions and page rules into AUTH_DB. Runs after
 * initAuthTables. The `ironforged_member` permission (not a role) opens /profile.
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

  // scripts/import-from-yume.mjs reads the role ids from this statement's text.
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

  // Retire legacy role ids if they reappear: move their holders to the current role, then drop them.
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

  // Clan ranks get the permission that opens /profile.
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

  // Team flags the site and the sesh sync check, besides matching the role name.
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

  // Attendance (Cruddy) access for the events team and the staff ranks that run the parser.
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

  // Developer and super_admin are app-only roles; the membership sync never grants or revokes them.
  const developerPerms = [
    'view_cruddy',
    'edit_cruddy',
    'is_events_team_member',
    'is_seasonal_team_member',
    'view_events_admin',
    'manage_events',
    'view_admin',
    'view_devops',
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

// ---------------------------------------------------------------------------------------------
// EVENT_TRACK_DB: members, the Iron Forged API mirror, site config, Forge Heat, XP race,
// seasonal events, drops and the Delve board
// ---------------------------------------------------------------------------------------------

/**
 * Creates the EVENT_TRACK_DB tables and adds columns newer than the database.
 *
 * @param {D1Database} db - The EVENT_TRACK_DB binding.
 * @returns {Promise<void>}
 */
export async function initClanTables(db) {
  // --- Members and ranks ---

  // Site-side member records (staff notes, join date); routes/clan/members.js and profile.js read them.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS clan_members (id INTEGER PRIMARY KEY AUTOINCREMENT, discord_id TEXT UNIQUE, rsn TEXT NOT NULL, display_name TEXT, join_date TEXT, rank TEXT, notes TEXT, is_active INTEGER DEFAULT 1, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();
  await addColumn(db, 'clan_members', 'is_active INTEGER DEFAULT 1');

  // Clan points come from the Iron Forged API mirror, so the old local scorer table goes.
  try {
    await db.prepare(`DROP TABLE IF EXISTS clan_point_config`).run();
  } catch {
    // Nothing to drop.
  }

  // Rank ladder (points and XP thresholds, colour, icon); GET /clan/ranks/config and profiles read it.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS clan_rank_config (id INTEGER PRIMARY KEY AUTOINCREMENT, rank_name TEXT NOT NULL UNIQUE, display_name TEXT, min_points INTEGER NOT NULL, color TEXT, icon TEXT, xp_required INTEGER, sort_order INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();
  await addColumn(db, 'clan_rank_config', 'xp_required INTEGER');

  // --- Iron Forged API mirror ---
  await createIronforgedMirrorTables(db);

  // --- Site settings, caches and small features ---

  await createClanAppConfigTable(db);

  // Mirror of Google Sheets gviz CSV reads, keyed by the gviz URL, so requests never wait on
  // Google. runSheetMirrorCron refreshes rows requested recently (`last_requested_at`) and prunes
  // the rest; `fetched_at` is the epoch ms of the last successful pull.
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

  // Display-name overrides for sesh event hosts by Discord id; the /sesh routes read it on top of
  // the names in AUTH_DB users. There is no `rsn` column.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS sesh_author_map (discord_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();

  // Homepage slider photos (`r2_key` is the image); events team brigadier+ manage them at
  // /clan/homepage-slides and the homepage reads them.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS homepage_slides (id TEXT PRIMARY KEY, image_url TEXT NOT NULL, r2_key TEXT, caption TEXT, position INTEGER NOT NULL, hidden INTEGER NOT NULL DEFAULT 0, created_by TEXT, created_at TEXT, updated_at TEXT)`,
    )
    .run();

  // Suggestion Box submissions, kept as a record besides the Discord post. `is_anonymous` hides
  // the sender from that post.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS clan_suggestions (id TEXT PRIMARY KEY, discord_id TEXT, rsn TEXT, category TEXT, message TEXT NOT NULL, is_anonymous INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();

  // --- Forge Heat ---
  await createForgeHeatTables(db);

  // --- Clan Skills XP race ---
  await createXpRaceTables(db);

  // --- Seasonal events ---

  // One row per seasonal event: dates, status, board size, sign-up window and the scoring and
  // sheet settings. The seasonal routes and the plugin endpoints read the active one.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS seasonal_events (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        starts_at TEXT NOT NULL,
        ends_at TEXT NOT NULL,
        titan_max_hp INTEGER NOT NULL DEFAULT 1000000,
        team_a_hp INTEGER NOT NULL DEFAULT 1000000,
        team_b_hp INTEGER NOT NULL DEFAULT 1000000,
        team_a_damage REAL NOT NULL DEFAULT 0,
        team_b_damage REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'draft',
        daily_damage_cap_per_player REAL,
        repeat_diminishing_json TEXT,
        captains_per_team INTEGER NOT NULL DEFAULT 0,
        enable_greenlog_bonus INTEGER NOT NULL DEFAULT 0,
        greenlog_default_bonus_damage REAL NOT NULL DEFAULT 5000,
        plugin_keyword TEXT NOT NULL DEFAULT 'if_event_list_rl_v1',
        seasonal_visibility_scope TEXT NOT NULL DEFAULT 'member',
        sheet_id TEXT,
        sheet_tab_scoreboard TEXT,
        sheet_tab_plugin_submissions TEXT,
        sheet_tab_manual_submissions TEXT,
        sheet_tab_event_config TEXT,
        sheet_tab_drop_values TEXT,
        sheet_tab_greenlog_requirements TEXT,
        sheet_write_webhook TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`,
    )
    .run();
  for (const column of [
    'captains_per_team INTEGER NOT NULL DEFAULT 0',
    'enable_greenlog_bonus INTEGER NOT NULL DEFAULT 0',
    'greenlog_default_bonus_damage REAL NOT NULL DEFAULT 5000',
    `plugin_keyword TEXT NOT NULL DEFAULT 'if_event_list_rl_v1'`,
    `seasonal_visibility_scope TEXT NOT NULL DEFAULT 'member'`,
    'sheet_id TEXT',
    'sheet_tab_scoreboard TEXT',
    'sheet_tab_plugin_submissions TEXT',
    'sheet_tab_manual_submissions TEXT',
    'sheet_tab_event_config TEXT',
    'sheet_tab_drop_values TEXT',
    'sheet_tab_greenlog_requirements TEXT',
    // The scoreboard write-back webhook; the drop_* URLs below are separate.
    'sheet_write_webhook TEXT',
    // Where member Submit Drop goes: 'discord' | 'sheet' | 'api', and the URL for each.
    `seasonal_submission_target TEXT NOT NULL DEFAULT 'discord'`,
    'drop_discord_webhook_url TEXT',
    'drop_sheet_webhook_url TEXT',
    'drop_api_url TEXT',
    // Receives an embed for every Submit Drop attempt, success or failure.
    'drop_log_webhook_url TEXT',
    'event_type TEXT',
    // Delve board size; null means the 9 x 15 default.
    'board_rows INTEGER',
    'board_cols INTEGER',
    // Website sign-ups: window and entry cost (null cost = 50000 ingots).
    'signups_open_at TEXT',
    'signups_close_at TEXT',
    'entry_cost_ingots INTEGER',
  ]) {
    await addColumn(db, 'seasonal_events', column);
  }

  // The staff-published team roster, one row per slot with members as a JSON array of RSNs.
  // GET /plugins/seasonal/teams serves it to the plugin, which caps it at 16 slots (lib/seasonalTeams.js).
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS seasonal_teams (event_id TEXT NOT NULL, slot INTEGER NOT NULL, key TEXT, name TEXT, color TEXT, members_json TEXT NOT NULL DEFAULT '[]', updated_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (event_id, slot))`,
    )
    .run();

  // Website sign-ups (lib/seasonalSignups.js): one row per signed-up player...
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS seasonal_signups (event_id TEXT, discord_id TEXT, rsn TEXT NOT NULL, rsn_key TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (event_id, discord_id))`,
    )
    .run();
  // ...the groups players sign up in together...
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS seasonal_signup_groups (id TEXT PRIMARY KEY, event_id TEXT NOT NULL, leader_discord_id TEXT NOT NULL, created_at TEXT NOT NULL)`,
    )
    .run();
  // ...and each group member's invite state.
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

  // --- Drops: submissions, inbox and catalog ---

  // A record of each Submit Drop the site relayed (boss, item, notes, R2 screenshot). The
  // event's Google Sheet stays the source of truth.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS seasonal_drop_submissions (id TEXT PRIMARY KEY, rsn TEXT NOT NULL, team TEXT NOT NULL, boss TEXT NOT NULL, screenshot_url TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();
  await addColumn(db, 'seasonal_drop_submissions', 'item TEXT');
  await addColumn(db, 'seasonal_drop_submissions', 'notes TEXT');

  await createDropInboxTable(db);

  // Bosses and items members can submit, with their seasonal damage values (lib/dropCatalog.js).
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
  await addColumn(db, 'drop_catalog', 'item_id INTEGER');
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_drop_catalog_enabled ON drop_catalog(enabled)`)
    .run();
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_drop_catalog_boss ON drop_catalog(boss_key)`)
    .run();

  // --- Delve board (lib/delveStore.js) ---

  // The event's task pool, by board row. `item_id` is the OSRS item whose icon the tile shows
  // (the site via the R2 icon mirror, RuneLite from its own cache).
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS delve_tasks (id TEXT PRIMARY KEY, event_id TEXT NOT NULL, row_index INTEGER NOT NULL, title TEXT NOT NULL, description TEXT, proof_hint TEXT, required_count INTEGER NOT NULL DEFAULT 1, position INTEGER NOT NULL DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();
  await addColumn(db, 'delve_tasks', 'required_count INTEGER NOT NULL DEFAULT 1');
  await addColumn(db, 'delve_tasks', 'position INTEGER NOT NULL DEFAULT 0');
  await addColumn(db, 'delve_tasks', 'item_id INTEGER');
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_delve_tasks_event ON delve_tasks(event_id, row_index)`)
    .run();

  // Rows listed here keep the task order for every team instead of shuffling (absent = shuffle).
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS delve_rows (event_id TEXT NOT NULL, row_index INTEGER NOT NULL, shuffle INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (event_id, row_index))`,
    )
    .run();

  // Each team's generated board: which task sits in which cell.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS delve_boards (event_id TEXT NOT NULL, team_slot INTEGER NOT NULL, row_index INTEGER NOT NULL, col_index INTEGER NOT NULL, task_id TEXT NOT NULL, PRIMARY KEY (event_id, team_slot, row_index, col_index))`,
    )
    .run();
}

/**
 * Creates the Iron Forged API mirror tables. lib/ironforgedMirror.js calls it before each sync,
 * since the crons can run before any route has initialised the database.
 *
 * @param {D1Database} db - The EVENT_TRACK_DB binding.
 * @returns {Promise<void>}
 */
export async function createIronforgedMirrorTables(db) {
  // The clan roster as the Iron Forged API reports it; membership sync, sign-ups and the XP race read it.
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

  // Members whose ingots the sign-ups "Update" button asked the ingot cron to refresh first;
  // cleared once their ingots sync.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ironforged_ingot_priority (member_id TEXT PRIMARY KEY, requested_at TEXT NOT NULL)`,
    )
    .run();

  // Each member's clan points and rank; profiles read it.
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

  // Each member's points broken down by source; profiles read it.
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

  // Each member's ingot balance; profiles and seasonal sign-ups (entry cost) read it.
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

  // When the crons last tried each member per sync kind. Stamped before the API call, so a member
  // whose sync fails waits for the next window instead of holding the head of the queue.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ironforged_sync_attempts (kind TEXT NOT NULL, member_id TEXT NOT NULL, attempted_at TEXT NOT NULL, PRIMARY KEY (kind, member_id))`,
    )
    .run();

  // Cursor and last result per mirror job; the mirror crons and their staff status view read it.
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
 * Creates clan_app_config: key/value site settings staff edit in Web Admin (drop inbox routing,
 * webhooks) and the JSON caches in lib/d1JsonCache.js, kept here rather than in redeploy-only
 * Worker secrets.
 *
 * @param {D1Database} db - The EVENT_TRACK_DB binding.
 * @returns {Promise<void>}
 */
export async function createClanAppConfigTable(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS clan_app_config (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();
}

/**
 * Creates the Forge Heat tables. lib/forgeHeatSync.js calls it before each run, so the cron never
 * depends on a route having initialised the database first.
 *
 * @param {D1Database} db - The EVENT_TRACK_DB binding.
 * @returns {Promise<void>}
 */
export async function createForgeHeatTables(db) {
  // One row per day of the clan activity score and its inputs; routes/forgeHeat.js serves the latest.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS forge_heat (
        date TEXT PRIMARY KEY,
        heat REAL NOT NULL,
        raw REAL,
        participation REAL,
        effort REAL,
        achievements REAL,
        active_members INTEGER,
        runeprofile_members INTEGER,
        participants INTEGER,
        capped_hours REAL,
        capped_points REAL,
        stage TEXT,
        stale INTEGER DEFAULT 0,
        failures INTEGER DEFAULT 0,
        sparks TEXT,
        updated_at TEXT
      )`,
    )
    .run();

  // When each member's RuneProfile first appeared, so a first history upload can't flood one day.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS forge_heat_member_seen (rsn TEXT PRIMARY KEY, first_seen_at TEXT NOT NULL)`,
    )
    .run();

  // A single row: when the cron last tried a run, so a failing run still waits its interval.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS forge_heat_state (id INTEGER PRIMARY KEY CHECK (id = 1), attempted_at TEXT)`,
    )
    .run();
}

/**
 * Creates the Clan Skills XP race tables. lib/clanXpRace.js and routes/clan/xpRace.js call it
 * before every read and write.
 *
 * @param {D1Database} db - The EVENT_TRACK_DB binding.
 * @returns {Promise<void>}
 */
export async function createXpRaceTables(db) {
  // The single race: start time, XP scale, who may see it and the name it is shown under.
  // `ended_at` is when the sync saw the race finish, not when the last XP was earned.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS clan_xp_race_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        start_at TEXT NOT NULL,
        xp_scale REAL NOT NULL DEFAULT 1,
        visibility_scope TEXT NOT NULL DEFAULT 'admiral',
        display_name TEXT NOT NULL DEFAULT 'John Ironforged',
        ended_at TEXT,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_by TEXT
      )`,
    )
    .run();
  await addColumn(db, 'clan_xp_race_config', 'xp_scale REAL NOT NULL DEFAULT 1');
  await addColumn(db, 'clan_xp_race_config', `visibility_scope TEXT NOT NULL DEFAULT 'admiral'`);
  await addColumn(
    db,
    'clan_xp_race_config',
    `display_name TEXT NOT NULL DEFAULT 'John Ironforged'`,
  );
  await addColumn(db, 'clan_xp_race_config', 'ended_at TEXT');

  // Each member's skill XP gained since the race start, filled by the staff sync step
  // (runXpRaceSyncStep); GET /clan/xp-race reads only the published snapshot.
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
  await addColumn(db, 'clan_xp_race_member_xp', `counted_skills_json TEXT NOT NULL DEFAULT '{}'`);
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_clan_xp_race_member_xp_start ON clan_xp_race_member_xp(start_at)`,
    )
    .run();

  // Bulk WOM gains held between sync steps before they are merged into clan_xp_race_member_xp.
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
}

/**
 * Creates drop_inbox: notable drops submitted from the plugin or the site, reviewed by staff.
 * Events claim rows later; Delve tile claims are rows with `team_slot` and `delve_task_id` set.
 * lib/dropInbox.js calls it too, because plugin submits never pass through initClanTables.
 *
 * @param {D1Database} db - The EVENT_TRACK_DB binding.
 * @returns {Promise<void>}
 */
export async function createDropInboxTable(db) {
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
  await addColumn(db, 'drop_inbox', 'team_slot INTEGER');
  await addColumn(db, 'drop_inbox', 'delve_task_id TEXT');
  await addColumn(db, 'drop_inbox', 'delve_pet INTEGER NOT NULL DEFAULT 0');
  // This unique index allowed one open claim per tile; multi-count tiles need several, and the
  // claim route enforces the cap instead.
  await db.prepare('DROP INDEX IF EXISTS idx_drop_inbox_delve_open').run();
  // Every Delve board load counts one team's claims; without this it walks every open drop.
  await db
    .prepare(
      'CREATE INDEX IF NOT EXISTS idx_drop_inbox_delve_team ON drop_inbox(event_id, team_slot, delve_task_id)',
    )
    .run();
}

// ---------------------------------------------------------------------------------------------
// ATTENDANCE_DB: event attendance
// ---------------------------------------------------------------------------------------------

/**
 * Creates the ATTENDANCE_DB tables.
 *
 * @param {D1Database} db - The ATTENDANCE_DB binding.
 * @returns {Promise<void>}
 */
export async function initAttendanceTables(db) {
  // One row per member per event attended; routes/attendance.js (Cruddy) reads and writes it.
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

  await createAttendanceNameSyncState(db);
}

/**
 * Creates the single-row cursor of the cron that renames attendance rows after WOM name
 * changes. lib/attendanceNameSync.js calls it before each run.
 *
 * @param {D1Database} db - The ATTENDANCE_DB binding.
 * @returns {Promise<void>}
 */
export async function createAttendanceNameSyncState(db) {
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
  await addColumn(db, 'attendance_name_sync_state', 'roster_json TEXT');
  await db
    .prepare(
      `INSERT OR IGNORE INTO attendance_name_sync_state (id, "offset", updated_at)
       VALUES (1, 0, NULL)`,
    )
    .run();
}
