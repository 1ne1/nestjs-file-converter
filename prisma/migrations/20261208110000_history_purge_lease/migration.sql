-- Lease + backoff columns for the expired-history purge, so a batch can be
-- claimed without holding a transaction open across S3 calls and rows whose
-- object cannot be deleted back off instead of blocking the queue.
-- All three are metadata-only changes on PostgreSQL 11+ (nullable / constant
-- default), so this is safe on a large table.
ALTER TABLE "TransformationHistory"
  ADD COLUMN "purgeLockedUntil" TIMESTAMP(3),
  ADD COLUMN "purgeAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "purgeNextAttemptAt" TIMESTAMP(3);
