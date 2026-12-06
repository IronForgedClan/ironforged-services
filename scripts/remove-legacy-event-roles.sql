-- Remove retired event_participant + event_team_leadership roles.
-- Leadership grants fold into events_team so workspace access is kept.

INSERT OR IGNORE INTO rbac_user_roles (discord_id, role_id, granted_by, granted_at)
SELECT discord_id, 'events_team', COALESCE(granted_by, 'legacy-migrate'), COALESCE(granted_at, datetime('now'))
FROM rbac_user_roles
WHERE role_id = 'event_team_leadership';

DELETE FROM rbac_user_roles WHERE role_id = 'event_team_leadership';
DELETE FROM rbac_user_roles WHERE role_id = 'event_participant';
DELETE FROM rbac_role_permissions WHERE role_id = 'event_team_leadership';
DELETE FROM rbac_role_permissions WHERE role_id = 'event_participant';
DELETE FROM rbac_roles WHERE id = 'event_team_leadership';
DELETE FROM rbac_roles WHERE id = 'event_participant';
