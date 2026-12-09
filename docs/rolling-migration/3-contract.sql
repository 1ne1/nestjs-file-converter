-- Contract: only after EVERY instance runs the new application version.
DROP TRIGGER "user_name_sync" ON "User";
DROP FUNCTION "user_name_sync"();

ALTER TABLE "User" DROP COLUMN "name";
ALTER TABLE "User" DROP COLUMN "photo";

DROP INDEX CONCURRENTLY IF EXISTS "TransformationHistory_userId_createdAt_idx";

-- Legacy tombstones embedded the original user id; replace with random ones.
UPDATE "User"
SET "email" = 'deleted.' || replace(gen_random_uuid()::text, '-', '') || '@example.invalid'
WHERE "status" = 'DELETED' AND "email" LIKE 'deleted-%@deleted.local';
