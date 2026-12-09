-- Run after 1-expand.sql, each statement on its own (never inside BEGIN).
-- Re-run the batched UPDATE until it reports UPDATE 0.

-- Batched backfill; the trigger keeps `name` in step.
UPDATE "User" SET "displayName" = "name"
WHERE "id" IN (SELECT "id" FROM "User" WHERE "displayName" IS NULL AND "name" IS NOT NULL LIMIT 10000);

-- Rows that would break the new FK on EmailChallenge.
DELETE FROM "EmailChallenge" WHERE "userId" IS NOT NULL AND "userId" NOT IN (SELECT "id" FROM "User");

ALTER TABLE "UserDeletionJob" VALIDATE CONSTRAINT "UserDeletionJob_userId_fkey";
ALTER TABLE "EmailChallenge" VALIDATE CONSTRAINT "EmailChallenge_userId_fkey";

CREATE INDEX CONCURRENTLY "UserDeletionJob_status_nextAttemptAt_idx" ON "UserDeletionJob"("status", "nextAttemptAt");
CREATE UNIQUE INDEX CONCURRENTLY "UserDeletionJob_userId_idempotencyKey_key" ON "UserDeletionJob"("userId", "idempotencyKey");
CREATE INDEX CONCURRENTLY "StorageCleanupJob_status_nextAttemptAt_idx" ON "StorageCleanupJob"("status", "nextAttemptAt");
CREATE INDEX CONCURRENTLY "EmailChallenge_userId_idx" ON "EmailChallenge"("userId");
CREATE INDEX CONCURRENTLY "EmailChallenge_expiresAt_idx" ON "EmailChallenge"("expiresAt");
CREATE INDEX CONCURRENTLY "TransformationHistory_userId_createdAt_id_idx" ON "TransformationHistory"("userId", "createdAt", "id");
CREATE INDEX CONCURRENTLY "TransformationHistory_userId_type_status_idx" ON "TransformationHistory"("userId", "type", "status");
CREATE INDEX CONCURRENTLY "User_createdAt_id_idx" ON "User"("createdAt", "id");
CREATE INDEX CONCURRENTLY "User_status_idx" ON "User"("status");
CREATE INDEX CONCURRENTLY "User_email_trgm_idx" ON "User" USING GIN ("email" gin_trgm_ops);
CREATE INDEX CONCURRENTLY "User_displayName_trgm_idx" ON "User" USING GIN ("displayName" gin_trgm_ops);
