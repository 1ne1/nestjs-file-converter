-- Trigram indexes back the admin user search (ILIKE %q%).
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- CreateEnum
CREATE TYPE "JobStatus" AS ENUM ('PENDING', 'RUNNING', 'DONE', 'FAILED');

-- AlterEnum
ALTER TYPE "UserStatus" ADD VALUE 'DELETING';

-- DropIndex
DROP INDEX "TransformationHistory_userId_createdAt_idx";

-- Rename instead of drop/add so profile names survive.
ALTER TABLE "User" RENAME COLUMN "name" TO "displayName";

-- Avatars are now stored as private storage keys, not client-supplied URLs.
-- Legacy values were arbitrary URLs, so they cannot be carried over.
ALTER TABLE "User" RENAME COLUMN "photo" TO "photoKey";
UPDATE "User" SET "photoKey" = NULL;

-- Legacy tombstones embedded the original user id; replace with random ones.
UPDATE "User"
SET "email" = 'deleted.' || replace(gen_random_uuid()::text, '-', '') || '@example.invalid'
WHERE "status" = 'DELETED' AND "email" LIKE 'deleted-%@deleted.local';

-- Challenges referencing users that no longer exist would break the new FK.
DELETE FROM "EmailChallenge" WHERE "userId" IS NOT NULL AND "userId" NOT IN (SELECT "id" FROM "User");

-- CreateTable
CREATE TABLE "UserDeletionJob" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "idempotencyKey" TEXT,
    "status" "JobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "UserDeletionJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StorageCleanupJob" (
    "id" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "status" "JobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StorageCleanupJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "UserDeletionJob_status_nextAttemptAt_idx" ON "UserDeletionJob"("status", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "UserDeletionJob_userId_idempotencyKey_key" ON "UserDeletionJob"("userId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "StorageCleanupJob_status_nextAttemptAt_idx" ON "StorageCleanupJob"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "EmailChallenge_userId_idx" ON "EmailChallenge"("userId");

-- CreateIndex
CREATE INDEX "EmailChallenge_expiresAt_idx" ON "EmailChallenge"("expiresAt");

-- CreateIndex
CREATE INDEX "TransformationHistory_userId_createdAt_id_idx" ON "TransformationHistory"("userId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "TransformationHistory_userId_type_status_idx" ON "TransformationHistory"("userId", "type", "status");

-- CreateIndex
CREATE INDEX "User_createdAt_id_idx" ON "User"("createdAt", "id");

-- CreateIndex
CREATE INDEX "User_status_idx" ON "User"("status");

-- CreateIndex
CREATE INDEX "User_email_trgm_idx" ON "User" USING GIN ("email" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "User_displayName_trgm_idx" ON "User" USING GIN ("displayName" gin_trgm_ops);

-- AddForeignKey
ALTER TABLE "UserDeletionJob" ADD CONSTRAINT "UserDeletionJob_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailChallenge" ADD CONSTRAINT "EmailChallenge_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

