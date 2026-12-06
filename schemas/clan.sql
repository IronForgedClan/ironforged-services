-- =============================================================================
-- CLAN SCHEMA
-- =============================================================================
-- Tables for clan member tracking and rank thresholds.
-- Clan points are sourced from the Iron Forged API mirror (not local scoring config).
-- Used by: clan routes
-- =============================================================================

-- Clan members - RSN to Discord mapping
CREATE TABLE IF NOT EXISTS clan_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  discord_id TEXT UNIQUE,
  rsn TEXT NOT NULL,
  display_name TEXT,
  join_date TEXT,
  rank TEXT,
  notes TEXT,
  is_active INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_clan_members_rsn ON clan_members(rsn);
CREATE INDEX IF NOT EXISTS idx_clan_members_discord ON clan_members(discord_id);

-- Rank configuration - point thresholds for ranks
CREATE TABLE IF NOT EXISTS clan_rank_config (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rank_name TEXT NOT NULL UNIQUE,
  display_name TEXT,
  min_points INTEGER NOT NULL,
  color TEXT,
  icon TEXT,
  sort_order INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_rank_config_points ON clan_rank_config(min_points);

-- Sesh author map - Discord ID to RSN for event hosting
CREATE TABLE IF NOT EXISTS sesh_author_map (
  discord_id TEXT PRIMARY KEY,
  rsn TEXT NOT NULL,
  display_name TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
