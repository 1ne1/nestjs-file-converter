-- A grant with no GrantAction rows used to mean "every action of the
-- permission", so adding an action to a permission silently widened every such
-- grant. From this release an empty grant allows nothing; "all actions" is
-- written out as one row per action.
--
-- Expand-safe: the previous release reads explicit lists correctly, so it keeps
-- working against the rewritten rows during a rolling deploy.
INSERT INTO "GrantAction" ("grantId", "permissionId", "action")
SELECT g."id", g."permissionId", pa."action"
FROM "RolePermission" g
JOIN "PermissionAction" pa ON pa."permissionId" = g."permissionId"
WHERE NOT EXISTS (
  SELECT 1 FROM "GrantAction" ga WHERE ga."grantId" = g."id"
);

-- Running instances reload their policy snapshot when the version moves.
INSERT INTO "RbacPolicyState" ("id", "version", "updatedAt")
VALUES (1, 2, now())
ON CONFLICT ("id") DO UPDATE
  SET "version" = "RbacPolicyState"."version" + 1,
      "updatedAt" = now();
