-- =============================================================================
-- OSRS AUTOMATION SCHEMA
-- =============================================================================
-- Tables for OSRS data automation rules and logging
-- Used by: osrs routes
-- =============================================================================

-- Automation rules
CREATE TABLE IF NOT EXISTS osrs_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT,
  source TEXT NOT NULL,
  trigger_type TEXT NOT NULL,
  trigger_config TEXT,
  action_type TEXT NOT NULL,
  action_config TEXT,
  is_enabled INTEGER DEFAULT 1,
  last_triggered TEXT,
  trigger_count INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_osrs_rules_source ON osrs_rules(source);
CREATE INDEX IF NOT EXISTS idx_osrs_rules_enabled ON osrs_rules(is_enabled);

-- Execution logs (read API exists; writers not implemented yet)
CREATE TABLE IF NOT EXISTS osrs_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id INTEGER,
  rule_name TEXT,
  source TEXT,
  trigger_type TEXT,
  trigger_data TEXT,
  action_type TEXT,
  action_result TEXT,
  success INTEGER DEFAULT 1,
  error_message TEXT,
  executed_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_osrs_logs_rule ON osrs_logs(rule_id);
CREATE INDEX IF NOT EXISTS idx_osrs_logs_time ON osrs_logs(executed_at);
