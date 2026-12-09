-- AlterTable
ALTER TABLE "Permission" ADD COLUMN     "actions" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "Permission" ALTER COLUMN "actions" SET NOT NULL;

-- AlterTable (swap the composite PK for a single id column; existing rows get
-- a generated id so this also works on a populated table)
ALTER TABLE "RolePermission" DROP CONSTRAINT "RolePermission_pkey";
ALTER TABLE "RolePermission" ADD COLUMN     "id" TEXT,
ADD COLUMN     "actions" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "RolePermission" ALTER COLUMN "actions" SET NOT NULL;
UPDATE "RolePermission" SET "id" = gen_random_uuid()::text WHERE "id" IS NULL;
ALTER TABLE "RolePermission" ALTER COLUMN "id" SET NOT NULL;
ALTER TABLE "RolePermission" ADD CONSTRAINT "RolePermission_pkey" PRIMARY KEY ("id");

-- CreateIndex
CREATE UNIQUE INDEX "RolePermission_roleId_permissionId_key" ON "RolePermission"("roleId", "permissionId");
