-- App-only roles (never granted/revoked by Iron Forged membership sync).
-- Idempotent — safe on auth-db and auth-db-dev.

INSERT OR IGNORE INTO rbac_permissions (id, name, description, category) VALUES
  ('view_dashboard', 'view_dashboard', 'Access to main dashboard', 'general'),
  ('view_docs', 'view_docs', 'Access to documentation', 'docs'),
  ('view_cruddy', 'view_cruddy', 'Access to Cruddy Panel (attendance)', 'attendance'),
  ('edit_cruddy', 'edit_cruddy', 'Edit attendance records', 'attendance'),
  ('view_events', 'view_events', 'View tile events', 'events'),
  ('join_events', 'join_events', 'Participate in tile events', 'events'),
  ('is_events_team_member', 'is_events_team_member', 'Access Events Team tools', 'events'),
  ('view_events_admin', 'view_events_admin', 'Access events admin panel', 'events'),
  ('manage_events', 'manage_events', 'Create/edit/delete events', 'events'),
  ('view_bingo', 'view_bingo', 'View bingo events', 'bingo'),
  ('join_bingo', 'join_bingo', 'Participate in bingo events', 'bingo'),
  ('view_bingo_admin', 'view_bingo_admin', 'Access bingo admin panel', 'bingo'),
  ('manage_bingo', 'manage_bingo', 'Create/edit/delete bingo events', 'bingo'),
  ('view_admin', 'view_admin', 'Access admin panel', 'admin'),
  ('manage_users', 'manage_users', 'Manage user permissions', 'admin'),
  ('manage_roles', 'manage_roles', 'Manage RBAC roles', 'admin'),
  ('view_devops', 'view_devops', 'Access DevOps panel', 'admin'),
  ('deploy_staging', 'deploy_staging', 'Deploy to staging environments', 'admin'),
  ('deploy_production', 'deploy_production', 'Deploy to production environments', 'admin'),
  ('trigger_deploy', 'trigger_deploy', 'Trigger deployments', 'admin'),
  ('view_architecture', 'view_architecture', 'View system architecture diagrams', 'admin'),
  ('view_logs', 'view_logs', 'View system logs', 'admin'),
  ('view_osrs', 'view_osrs', 'Access OSRS automation', 'osrs'),
  ('manage_osrs', 'manage_osrs', 'Manage OSRS automation rules', 'osrs'),
  ('edit_events', 'edit_events', 'Edit events', 'events'),
  ('approve_submissions', 'approve_submissions', 'Approve submissions', 'events'),
  ('delete_cruddy', 'delete_cruddy', 'Delete attendance records', 'attendance'),
  ('participate_events', 'participate_events', 'Participate in events', 'events'),
  ('ironforged_member', 'ironforged_member', 'Basic Iron Forged clan member access', 'ironforged');

INSERT OR IGNORE INTO rbac_roles (id, name, description, color, priority, is_default) VALUES
  ('developer', 'Developer', 'Web / DevOps access (app-managed; not IF-synced)', '#8b5cf6', 30, 0),
  ('super_admin', 'Super Admin', 'Full system access (app-managed; not IF-synced)', '#ef4444', 100, 0);

INSERT OR IGNORE INTO rbac_role_permissions (role_id, permission_id) VALUES
  ('developer', 'view_dashboard'),
  ('developer', 'view_docs'),
  ('developer', 'view_cruddy'),
  ('developer', 'edit_cruddy'),
  ('developer', 'view_events'),
  ('developer', 'join_events'),
  ('developer', 'is_events_team_member'),
  ('developer', 'view_events_admin'),
  ('developer', 'manage_events'),
  ('developer', 'view_bingo'),
  ('developer', 'join_bingo'),
  ('developer', 'view_bingo_admin'),
  ('developer', 'manage_bingo'),
  ('developer', 'view_admin'),
  ('developer', 'view_devops'),
  ('developer', 'deploy_staging'),
  ('developer', 'view_architecture'),
  ('developer', 'view_osrs'),
  ('developer', 'manage_osrs'),
  ('developer', 'ironforged_member'),
  ('developer', 'manage_users');

-- Super Admin: every known permission
INSERT OR IGNORE INTO rbac_role_permissions (role_id, permission_id)
SELECT 'super_admin', id FROM rbac_permissions;
