-- CreateTable
CREATE TABLE "PermissionAction" (
    "permissionId" TEXT NOT NULL,
    "action" TEXT NOT NULL,

    CONSTRAINT "PermissionAction_pkey" PRIMARY KEY ("permissionId","action")
);

-- CreateTable
CREATE TABLE "GrantAction" (
    "grantId" TEXT NOT NULL,
    "permissionId" TEXT NOT NULL,
    "action" TEXT NOT NULL,

    CONSTRAINT "GrantAction_pkey" PRIMARY KEY ("grantId","action")
);

-- CreateTable
CREATE TABLE "RbacPolicyState" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "version" BIGINT NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RbacPolicyState_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RolePermission_permissionId_idx" ON "RolePermission"("permissionId");

-- CreateIndex
CREATE UNIQUE INDEX "RolePermission_id_permissionId_key" ON "RolePermission"("id", "permissionId");

-- CreateIndex
CREATE INDEX "UserRole_roleId_idx" ON "UserRole"("roleId");

-- Migrate legacy text[] action columns into the normalised tables.
-- Grant actions the permission did not list are added to the permission first
-- so the composite foreign key holds.
INSERT INTO "PermissionAction" ("permissionId", "action")
SELECT DISTINCT p."id", a FROM "Permission" p, unnest(p."actions") AS a;

INSERT INTO "PermissionAction" ("permissionId", "action")
SELECT DISTINCT rp."permissionId", a FROM "RolePermission" rp, unnest(rp."actions") AS a
ON CONFLICT DO NOTHING;

INSERT INTO "GrantAction" ("grantId", "permissionId", "action")
SELECT DISTINCT rp."id", rp."permissionId", a FROM "RolePermission" rp, unnest(rp."actions") AS a;

INSERT INTO "RbacPolicyState" ("id", "version", "updatedAt") VALUES (1, 1, CURRENT_TIMESTAMP);

-- AddForeignKey
ALTER TABLE "PermissionAction" ADD CONSTRAINT "PermissionAction_permissionId_fkey" FOREIGN KEY ("permissionId") REFERENCES "Permission"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GrantAction" ADD CONSTRAINT "GrantAction_grantId_permissionId_fkey" FOREIGN KEY ("grantId", "permissionId") REFERENCES "RolePermission"("id", "permissionId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GrantAction" ADD CONSTRAINT "GrantAction_permissionId_action_fkey" FOREIGN KEY ("permissionId", "action") REFERENCES "PermissionAction"("permissionId", "action") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "Permission" DROP COLUMN "actions";

-- AlterTable
ALTER TABLE "RolePermission" DROP COLUMN "actions";
