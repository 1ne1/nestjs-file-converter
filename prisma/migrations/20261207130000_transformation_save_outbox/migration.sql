-- CreateEnum
CREATE TYPE "SaveState" AS ENUM ('NONE', 'PENDING', 'SAVED', 'FAILED');

-- AlterTable
ALTER TABLE "TransformationHistory" ADD COLUMN     "saveState" "SaveState" NOT NULL DEFAULT 'NONE';

-- CreateTable
CREATE TABLE "TransformationSaveJob" (
    "id" TEXT NOT NULL,
    "historyId" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "payload" BYTEA NOT NULL,
    "status" "JobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TransformationSaveJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "TransformationSaveJob_historyId_key" ON "TransformationSaveJob"("historyId");

-- CreateIndex
CREATE INDEX "TransformationSaveJob_status_nextAttemptAt_idx" ON "TransformationSaveJob"("status", "nextAttemptAt");

-- AddForeignKey
ALTER TABLE "TransformationSaveJob" ADD CONSTRAINT "TransformationSaveJob_historyId_fkey" FOREIGN KEY ("historyId") REFERENCES "TransformationHistory"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Backfill: rows that already have a stored file were saved.
UPDATE "TransformationHistory" SET "saveState" = 'SAVED' WHERE "fileId" IS NOT NULL;
