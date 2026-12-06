-- =============================================================================
-- ATTENDANCE SCHEMA
-- =============================================================================
-- Tables for tracking clan event attendance (Cruddy Panel)
-- Used by: attendance routes
-- =============================================================================

-- Main attendance records
CREATE TABLE IF NOT EXISTS attendance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  event TEXT,
  date TEXT NOT NULL,
  host TEXT,
  recorded_at TEXT DEFAULT CURRENT_TIMESTAMP,
  recorded_by TEXT
);

CREATE INDEX IF NOT EXISTS idx_attendance_name ON attendance(name);
CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance(date);
CREATE INDEX IF NOT EXISTS idx_attendance_event ON attendance(event);
CREATE INDEX IF NOT EXISTS idx_attendance_host ON attendance(host);
CREATE INDEX IF NOT EXISTS idx_attendance_name_date ON attendance(name, date);

-- WOM name-change sync cron cursor (single-row state)
CREATE TABLE IF NOT EXISTS attendance_name_sync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  "offset" INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT,
  last_applied_json TEXT,
  last_error TEXT
);
