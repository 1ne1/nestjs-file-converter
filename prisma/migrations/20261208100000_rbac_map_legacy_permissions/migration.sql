-- 20261207110000 copied legacy permission names (`users.read`, `rbac.manage`,
-- ...) verbatim into the normalised tables, but the code only honours the
-- catalog `resource@action` form. Rewrite the grants so roles that held a
-- legacy permission hold its catalog equivalent(s) instead.
--
--   legacy name                    -> catalog resource / action(s)
--   users.list                     -> users / list
--   users.read                     -> users / read_any
--   users.update                   -> users / update_any, photo_update_any
--   users.delete                   -> users / delete_any, deletion_status_any
--   rbac.manage                    -> rbac / manage
--   transformations.history.admin  -> transformations / history_any, download_any
--
-- Legacy `actions` arrays only ever narrowed a check that was never made with
-- an action, so they carry no meaning in the new model and are dropped with
-- the legacy permission. Names that are not in this table (for example the
-- demo permission `rbac.demo`) are left in place: the seed refuses to run until
-- an operator maps or removes them.
CREATE TEMP TABLE "_legacy_permission_map" (
  "legacy" text NOT NULL,
  "resource" text NOT NULL,
  "action" text NOT NULL
) ON COMMIT DROP;

INSERT INTO "_legacy_permission_map" ("legacy", "resource", "action") VALUES
  ('users.list', 'users', 'list'),
  ('users.read', 'users', 'read_any'),
  ('users.update', 'users', 'update_any'),
  ('users.update', 'users', 'photo_update_any'),
  ('users.delete', 'users', 'delete_any'),
  ('users.delete', 'users', 'deletion_status_any'),
  ('rbac.manage', 'rbac', 'manage'),
  ('transformations.history.admin', 'transformations', 'history_any'),
  ('transformations.history.admin', 'transformations', 'download_any');

-- Only legacy names that actually exist drive any change.
CREATE TEMP TABLE "_legacy_present" ON COMMIT DROP AS
SELECT m.* FROM "_legacy_permission_map" m
WHERE EXISTS (SELECT 1 FROM "Permission" p WHERE p."name" = m."legacy");

-- Target permissions and their actions.
INSERT INTO "Permission" ("id", "name", "updatedAt")
SELECT gen_random_uuid()::text, r."resource", CURRENT_TIMESTAMP
FROM (SELECT DISTINCT "resource" FROM "_legacy_present") r
ON CONFLICT ("name") DO NOTHING;

INSERT INTO "PermissionAction" ("permissionId", "action")
SELECT DISTINCT t."id", m."action"
FROM "_legacy_present" m
JOIN "Permission" t ON t."name" = m."resource"
ON CONFLICT DO NOTHING;

-- A target grant that exists with no listed actions already means "every
-- action"; it must not be narrowed, and a freshly created grant must list its
-- actions explicitly so it does not become all-actions by accident.
CREATE TEMP TABLE "_all_action_grants" ON COMMIT DROP AS
SELECT g."id"
FROM "RolePermission" g
JOIN "Permission" t ON t."id" = g."permissionId"
WHERE t."name" IN (SELECT "resource" FROM "_legacy_present")
  AND NOT EXISTS (SELECT 1 FROM "GrantAction" ga WHERE ga."grantId" = g."id");

INSERT INTO "RolePermission" ("id", "roleId", "permissionId", "updatedAt")
SELECT gen_random_uuid()::text, rp."roleId", t."id", CURRENT_TIMESTAMP
FROM "RolePermission" rp
JOIN "Permission" l ON l."id" = rp."permissionId"
JOIN "_legacy_present" m ON m."legacy" = l."name"
JOIN "Permission" t ON t."name" = m."resource"
GROUP BY rp."roleId", t."id"
ON CONFLICT ("roleId", "permissionId") DO NOTHING;

INSERT INTO "GrantAction" ("grantId", "permissionId", "action")
SELECT DISTINCT g."id", t."id", m."action"
FROM "RolePermission" rp
JOIN "Permission" l ON l."id" = rp."permissionId"
JOIN "_legacy_present" m ON m."legacy" = l."name"
JOIN "Permission" t ON t."name" = m."resource"
JOIN "RolePermission" g ON g."roleId" = rp."roleId" AND g."permissionId" = t."id"
WHERE g."id" NOT IN (SELECT "id" FROM "_all_action_grants")
ON CONFLICT DO NOTHING;

-- Drop the legacy rows (children first: GrantAction -> PermissionAction is RESTRICT).
DELETE FROM "GrantAction"
WHERE "permissionId" IN (SELECT "id" FROM "Permission" WHERE "name" IN (SELECT "legacy" FROM "_legacy_present"));
DELETE FROM "RolePermission"
WHERE "permissionId" IN (SELECT "id" FROM "Permission" WHERE "name" IN (SELECT "legacy" FROM "_legacy_present"));
DELETE FROM "Permission" WHERE "name" IN (SELECT "legacy" FROM "_legacy_present");

-- Every instance must notice the policy change.
UPDATE "RbacPolicyState" SET "version" = "version" + 1, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = 1;

-- Anything still dotted/legacy-shaped is unmapped: surface it now, the seed fails on it.
DO $$
DECLARE
  leftover text;
BEGIN
  SELECT string_agg("name", ', ' ORDER BY "name") INTO leftover
  FROM "Permission" WHERE "name" !~ '^[a-z][a-z0-9_]{0,63}$';
  IF leftover IS NOT NULL THEN
    RAISE WARNING 'Unmapped legacy permissions remain (grants on them are inert): %', leftover;
  END IF;
END
$$;
