-- =============================================================================
-- AUTH SCHEMA
-- =============================================================================
-- Central authentication and RBAC tables
-- Used by: auth routes, admin routes
-- =============================================================================

-- Users table - stores Discord user information
CREATE TABLE IF NOT EXISTS users (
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
);

-- Sessions table - JWT session management
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  discord_id TEXT NOT NULL REFERENCES users(discord_id),
  token_hash TEXT NOT NULL,
  user_agent TEXT,
  ip_address TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_discord_id ON sessions(discord_id);

-- =============================================================================
-- RBAC TABLES
-- =============================================================================

-- Roles table
CREATE TABLE IF NOT EXISTS rbac_roles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  color TEXT DEFAULT '#808080',
  priority INTEGER DEFAULT 0,
  is_default INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- Permissions table
CREATE TABLE IF NOT EXISTS rbac_permissions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  category TEXT DEFAULT 'general',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- Role-Permission mapping
CREATE TABLE IF NOT EXISTS rbac_role_permissions (
  role_id TEXT NOT NULL REFERENCES rbac_roles(id) ON DELETE CASCADE,
  permission_id TEXT NOT NULL REFERENCES rbac_permissions(id) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_id)
);

-- User-Role mapping
CREATE TABLE IF NOT EXISTS rbac_user_roles (
  discord_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  granted_by TEXT,
  granted_at TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (discord_id, role_id)
);

CREATE INDEX IF NOT EXISTS idx_user_roles_discord ON rbac_user_roles(discord_id);
CREATE INDEX IF NOT EXISTS idx_role_perms_role ON rbac_role_permissions(role_id);

-- =============================================================================
-- RESOURCE-BASED ACCESS CONTROL
-- =============================================================================

CREATE TABLE IF NOT EXISTS rbac_resources (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  identifier TEXT NOT NULL,
  description TEXT,
  parent_id TEXT,
  is_public INTEGER DEFAULT 0,
  is_active INTEGER DEFAULT 1,
  require_all INTEGER DEFAULT 1,
  auto_registered INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS rbac_resource_permissions (
  resource_id TEXT NOT NULL REFERENCES rbac_resources(id) ON DELETE CASCADE,
  permission_id TEXT NOT NULL REFERENCES rbac_permissions(id) ON DELETE CASCADE,
  PRIMARY KEY (resource_id, permission_id)
);

CREATE INDEX IF NOT EXISTS idx_resources_identifier ON rbac_resources(identifier);
CREATE INDEX IF NOT EXISTS idx_resources_type ON rbac_resources(type);
CREATE INDEX IF NOT EXISTS idx_resource_perms_resource ON rbac_resource_permissions(resource_id);

-- =============================================================================
-- AUDIT & RATE LIMITING
-- =============================================================================

CREATE TABLE IF NOT EXISTS activity_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  discord_id TEXT,
  discord_username TEXT,
  action TEXT NOT NULL,
  details TEXT,
  ip_address TEXT,
  user_agent TEXT,
  timestamp TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_activity_logs_discord ON activity_logs(discord_id);
CREATE INDEX IF NOT EXISTS idx_activity_logs_timestamp ON activity_logs(timestamp);
CREATE INDEX IF NOT EXISTS idx_activity_logs_action ON activity_logs(action);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER DEFAULT 1,
  expires_at INTEGER
);

-- =============================================================================
-- SERVICE KEYS
-- =============================================================================

CREATE TABLE IF NOT EXISTS service_keys (
  id TEXT PRIMARY KEY,
  service_name TEXT NOT NULL UNIQUE,
  key_hash TEXT NOT NULL,
  permissions TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  last_used TEXT
);
