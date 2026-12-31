/**
 * The whole D1 schema, by database and then by area. Routes run the init* functions on first use;
 * libs whose crons can run first call the create* helpers. Every statement is idempotent (IF NOT
 * EXISTS, guarded ALTER, INSERT OR IGNORE), so running them on every cold start is safe.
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
 * Creates api_clients (keys for the read-only /v1 bot API; only the SHA-256 of a key is stored).
 * Idempotent; lib/apiClients.js also calls it on first use because initAuthTables only runs at login.
 *
 * @param {D1Database} db - The AUTH_DB binding.
 * @returns {Promise<void>}
 */
export async function createApiClientsTable(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS api_clients (id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, created_by TEXT, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT)`,
    )
    .run();
  // NULL expires_at = never expires; issued_to is the holder's Discord id.
  await addColumn(db, 'api_clients', 'expires_at TEXT');
  await addColumn(db, 'api_clients', 'issued_to TEXT');
  await addColumn(db, 'api_clients', 'issued_to_name TEXT');
}

/**
 * Creates the AUTH_DB tables.
 *
 * @param {D1Database} db - The AUTH_DB binding.
 * @returns {Promise<void>}
 */
export async function initAuthTables(db) {
  // --- Users and sessions ---

  // One row per Discord account that has logged in; getAuthUser reads it on every signed-in request.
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

  // One row per login; getAuthUser checks the JWT's session id is here and unexpired. Logout
  // deletes it.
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

  await createApiClientsTable(db);

  // --- Audit and rate limiting ---

  // Audit trail written by logActivity / lib/audit.js (staff actions, crons, client beacons).
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS activity_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, discord_id TEXT, discord_username TEXT, action TEXT NOT NULL, details TEXT, ip_address TEXT, user_agent TEXT, timestamp TEXT DEFAULT CURRENT_TIMESTAMP)`,
    )
    .run();
  // The per-user audit view filters on the acting user, newest first.
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_activity_logs_user ON activity_logs(discord_id, timestamp)`,
    )
    .run();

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
  await createClanActivityTable(db);

  // --- Seasonal events ---

  // One row per seasonal event: dates, status, board size, sign-up window and the scoring and
  // sheet settings. The seasonal routes and the plugin endpoints read the active one. Nothing
  // reads titan_max_hp or the team_a/b_hp and _damage columns; they stay so the import from the
  // old databases can copy existing rows.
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

  await createSeasonalTeamsTable(db);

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

  await createDropCatalogTable(db);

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
  // Staff switch a tile off when Claude can't judge its proof (lib/submissionCheck.js auto-approve).
  await addColumn(db, 'delve_tasks', 'auto_approve INTEGER NOT NULL DEFAULT 1');
  // Named pieces of a "one of each" tile, as JSON [{name,count}]; null means a plain count.
  await addColumn(db, 'delve_tasks', 'parts_json TEXT');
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
 * Creates clan_activity: the RuneProfile clan feed snapshot lib/activitySnapshot.js keeps for
 * GET /v1/activity. payload_json is the RuneProfile `data` object as received.
 *
 * @param {D1Database} db - The EVENT_TRACK_DB binding.
 * @returns {Promise<void>}
 */
export async function createClanActivityTable(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS clan_activity (id TEXT PRIMARY KEY, type TEXT NOT NULL, rsn TEXT NOT NULL, occurred_at TEXT NOT NULL, payload_json TEXT NOT NULL, stored_at TEXT NOT NULL)`,
    )
    .run();
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_clan_activity_occurred ON clan_activity (occurred_at)`)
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
  // AI suggestion for staff (lib/submissionCheck.js); verdict is empty when ai_error is set.
  for (const col of [
    'ai_verdict',
    'ai_reason',
    'ai_seen',
    'ai_model',
    'ai_checked_at',
    'ai_error',
  ]) {
    await addColumn(db, 'drop_inbox', col + ' TEXT');
  }
  await addColumn(db, 'drop_inbox', 'ai_keyword_seen INTEGER');
  // Which named piece of a Delve tile the claim is for (delve_tasks.parts_json).
  await addColumn(db, 'drop_inbox', 'delve_part TEXT');
  // The exact item in the screenshot: ai_item from the AI check, exact_item when staff correct it.
  await addColumn(db, 'drop_inbox', 'ai_item TEXT');
  await addColumn(db, 'drop_inbox', 'exact_item TEXT');
  // Screenshot time check: the browser's offset and the tile's open time at claim, the overlay time as read, and it in UTC.
  await addColumn(db, 'drop_inbox', 'client_tz_offset INTEGER');
  await addColumn(db, 'drop_inbox', 'tile_opened_at TEXT');
  await addColumn(db, 'drop_inbox', 'ai_shot_time TEXT');
  await addColumn(db, 'drop_inbox', 'shot_at TEXT');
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

/**
 * Creates seasonal_teams: the staff-published team roster, one row per slot with members as a
 * JSON array of RSNs. GET /plugins/seasonal/teams serves it to the plugin, which shows at most 10
 * slots (lib/seasonalTeams.js), and that lib calls this before every read and write.
 *
 * @param {D1Database} db - The EVENT_TRACK_DB binding.
 * @returns {Promise<void>}
 */
export async function createSeasonalTeamsTable(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS seasonal_teams (event_id TEXT NOT NULL, slot INTEGER NOT NULL, key TEXT, name TEXT, color TEXT, members_json TEXT NOT NULL DEFAULT '[]', updated_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (event_id, slot))`,
    )
    .run();
}

/**
 * Creates drop_catalog: the bosses and items members can submit, with their seasonal damage
 * values. lib/dropCatalog.js calls it before every read and write, then backfills item ids.
 *
 * @param {D1Database} db - The EVENT_TRACK_DB binding.
 * @returns {Promise<void>}
 */
export async function createDropCatalogTable(db) {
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
