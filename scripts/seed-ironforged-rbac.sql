-- Align clan roles with page:ironforged:/profile resource ACL.
-- Membership sync grants role `member`/`prospect`/staff ranks; profile requires
-- permission `ironforged_member`. Idempotent — safe on prod + auth-db-dev.

INSERT OR IGNORE INTO rbac_permissions (id, name, description, category) VALUES
  ('ironforged_member', 'ironforged_member', 'Basic Iron Forged clan member access', 'ironforged');

INSERT OR IGNORE INTO rbac_roles (id, name, description, color, priority, is_default) VALUES
  ('member', 'Member', 'Basic clan member access', '#6b7280', 0, 1),
  ('prospect', 'Prospect', 'Trial / prospect clan member', '#a8a29e', 0, 0),
  ('staff', 'Staff', 'Clan staff rank', '#f59e0b', 10, 0),
  ('brigadier', 'Brigadier', 'Brigadier staff rank', '#f97316', 12, 0),
  ('marshal', 'Marshal', 'Marshal staff rank', '#ea580c', 14, 0),
  ('owners', 'Owners', 'Clan ownership rank', '#dc2626', 16, 0);

INSERT OR IGNORE INTO rbac_role_permissions (role_id, permission_id) VALUES
  ('member', 'ironforged_member'),
  ('prospect', 'ironforged_member'),
  ('staff', 'ironforged_member'),
  ('brigadier', 'ironforged_member'),
  ('marshal', 'ironforged_member'),
  ('owners', 'ironforged_member'),
  ('developer', 'ironforged_member');

INSERT OR IGNORE INTO rbac_resources (id, type, name, identifier, description, is_public, is_active) VALUES
  ('page:ironforged:/', 'page', 'Home', '/', 'Iron Forged landing page', 1, 1),
  ('page:ironforged:/profile', 'page', 'Profile', '/profile', 'User clan profile', 0, 1),
  ('page:ironforged:/events', 'page', 'Events Calendar', '/events', 'Clan events calendar', 1, 1),
  ('page:ironforged:/news', 'page', 'News', '/news', 'Clan news and updates', 1, 1);

INSERT OR IGNORE INTO rbac_resource_permissions (resource_id, permission_id) VALUES
  ('page:ironforged:/profile', 'ironforged_member');
