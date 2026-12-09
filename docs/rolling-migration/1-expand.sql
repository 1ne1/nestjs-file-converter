-- Expand for 20261207120000_users_profile_deletion_jobs: additive only, so the
-- previous application version keeps working while new instances roll out.
-- Run each statement block with lock_timeout set; none rewrites a table.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TYPE "JobStatus" AS ENUM ('PENDING', 'RUNNING', 'DONE', 'FAILED');

-- Not allowed inside a transaction block together with its first use; run it alone.
ALTER TYPE "UserStatus" ADD VALUE IF NOT EXISTS 'DELETING';

ALTER TABLE "User" ADD COLUMN "displayName" TEXT;
ALTER TABLE "User" ADD COLUMN "photoKey" TEXT;

-- Old instances write name/photo, new ones displayName/photoKey. Keep the
-- name pair in step both ways until the contract step. Legacy `photo` values are
-- arbitrary URLs and are intentionally NOT copied to photoKey.
CREATE FUNCTION "user_name_sync"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."displayName" IS NULL THEN NEW."displayName" := NEW."name";
    ELSIF NEW."name" IS NULL THEN NEW."name" := NEW."displayName";
    END IF;
  ELSIF NEW."name" IS DISTINCT FROM OLD."name" THEN
    NEW."displayName" := NEW."name";
  ELSIF NEW."displayName" IS DISTINCT FROM OLD."displayName" THEN
    NEW."name" := NEW."displayName";
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER "user_name_sync" BEFORE INSERT OR UPDATE ON "User"
  FOR EACH ROW EXECUTE FUNCTION "user_name_sync"();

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

-- NOT VALID: no full-table scan under lock; validated by 3-backfill-and-indexes.sql.
ALTER TABLE "UserDeletionJob" ADD CONSTRAINT "UserDeletionJob_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
ALTER TABLE "EmailChallenge" ADD CONSTRAINT "EmailChallenge_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
