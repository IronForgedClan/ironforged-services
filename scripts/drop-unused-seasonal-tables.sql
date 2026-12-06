-- Drop unused D1 seasonal "damage engine" satellite tables.
-- Live seasonal UI is sheet-driven (sheet_cache + seasonal_events).
-- Safe to run on event_tracking and event_tracking-dev AFTER or AFTER deploying
-- the worker that no longer creates/reads these tables.
--
-- KEEP: seasonal_events, sheet_cache, seasonal_drop_submissions

DROP TABLE IF EXISTS seasonal_event_captain_ability_uses;
DROP TABLE IF EXISTS seasonal_event_captain_abilities;
DROP TABLE IF EXISTS seasonal_event_greenlog_awards;
DROP TABLE IF EXISTS seasonal_event_greenlog_requirements;
DROP TABLE IF EXISTS seasonal_event_milestone_awards;
DROP TABLE IF EXISTS seasonal_event_milestones;
DROP TABLE IF EXISTS seasonal_event_ingest_keys;
DROP TABLE IF EXISTS seasonal_event_uniques;
DROP TABLE IF EXISTS seasonal_event_submissions;
DROP TABLE IF EXISTS seasonal_event_manual_entries;
DROP TABLE IF EXISTS seasonal_event_team_members;
DROP TABLE IF EXISTS seasonal_event_drop_values;
DROP TABLE IF EXISTS seasonal_event_teams;
