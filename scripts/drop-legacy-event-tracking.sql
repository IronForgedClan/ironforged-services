-- Drop legacy / unused tables from EVENT_TRACK_DB.
-- Live SoT for identity is AUTH_DB; attendance is ATTENDANCE_DB.
-- Safe to run on event_tracking and event_tracking-dev.

-- Old tile-events app (events.api era)
DROP TABLE IF EXISTS tile_submissions;
DROP TABLE IF EXISTS tile_event_progress;
DROP TABLE IF EXISTS tile_event_tiles;
DROP TABLE IF EXISTS tile_events;

-- Duplicate of ATTENDANCE_DB (should not live here)
DROP TABLE IF EXISTS attendance;

-- Auth/RBAC duplicates of AUTH_DB
DROP TABLE IF EXISTS activity_logs;
DROP TABLE IF EXISTS admin_users;
DROP TABLE IF EXISTS error_logs;
DROP TABLE IF EXISTS event_users;
DROP TABLE IF EXISTS rate_limits;
DROP TABLE IF EXISTS rbac_role_permissions;
DROP TABLE IF EXISTS rbac_user_roles;
DROP TABLE IF EXISTS rbac_permissions;
DROP TABLE IF EXISTS rbac_roles;
DROP TABLE IF EXISTS users;
DROP TABLE IF EXISTS site_settings;

-- OSRS tables never wired to a reader/writer
DROP TABLE IF EXISTS osrs_state;
DROP TABLE IF EXISTS osrs_watchlist;
