-- Staff team roles for User Management + AuthContext team gates.
-- Idempotent — safe on auth-db and auth-db-dev.

INSERT OR IGNORE INTO rbac_permissions (id, name, description, category) VALUES
  ('is_events_team_member', 'is_events_team_member', 'Access Events Team tools', 'events'),
  ('view_cruddy', 'view_cruddy', 'View attendance / Cruddy panel', 'events'),
  ('edit_cruddy', 'edit_cruddy', 'Edit attendance / Cruddy panel', 'events');

INSERT OR IGNORE INTO rbac_roles (id, name, description, color, priority, is_default) VALUES
  ('admirals', 'Admirals', 'Admiral staff rank', '#ea580c', 13, 0),
  ('events_team', 'Events Team', 'Events team workspace access', '#0097bd', 9, 0),
  ('discord_team', 'Discord Team', 'Discord team workspace access', '#5865f2', 9, 0),
  ('recruitment_team', 'Recruitment Team', 'Recruitment team workspace access', '#22c55e', 9, 0),
  ('pvm_mentor_team', 'PvM Mentor Team', 'PvM mentor team workspace access', '#a855f7', 9, 0);

INSERT OR IGNORE INTO rbac_role_permissions (role_id, permission_id) VALUES
  ('events_team', 'is_events_team_member'),
  ('events_team', 'view_cruddy'),
  ('events_team', 'edit_cruddy'),
  ('staff', 'view_cruddy'),
  ('staff', 'edit_cruddy'),
  ('brigadier', 'view_cruddy'),
  ('brigadier', 'edit_cruddy'),
  ('admirals', 'ironforged_member'),
  ('admirals', 'view_cruddy'),
  ('admirals', 'edit_cruddy'),
  ('marshal', 'view_cruddy'),
  ('marshal', 'edit_cruddy'),
  ('owners', 'view_cruddy'),
  ('owners', 'edit_cruddy');
