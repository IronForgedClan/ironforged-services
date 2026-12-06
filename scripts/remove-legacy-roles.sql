-- Remove legacy role ids. Keep permission `ironforged_member` (profile ACL).
-- Migrate assignments first, then delete role rows. Idempotent.

-- events-team-member → events_team
INSERT OR IGNORE INTO rbac_user_roles (discord_id, role_id, granted_by, granted_at)
SELECT discord_id, 'events_team', COALESCE(granted_by, 'legacy-migrate'), COALESCE(granted_at, datetime('now'))
FROM rbac_user_roles
WHERE role_id = 'events-team-member';

DELETE FROM rbac_user_roles WHERE role_id = 'events-team-member';
DELETE FROM rbac_role_permissions WHERE role_id = 'events-team-member';
DELETE FROM rbac_roles WHERE id = 'events-team-member';

-- ironforged_member *role* → member (permission ironforged_member remains)
INSERT OR IGNORE INTO rbac_user_roles (discord_id, role_id, granted_by, granted_at)
SELECT discord_id, 'member', COALESCE(granted_by, 'legacy-migrate'), COALESCE(granted_at, datetime('now'))
FROM rbac_user_roles
WHERE role_id = 'ironforged_member';

DELETE FROM rbac_user_roles WHERE role_id = 'ironforged_member';
DELETE FROM rbac_role_permissions WHERE role_id = 'ironforged_member';
DELETE FROM rbac_roles WHERE id = 'ironforged_member';
