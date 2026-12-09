import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';

import { PrismaService } from '@/core/database/prisma.service';
import { backoffDate } from '@/core/jobs/claim-jobs';
import { StorageService } from '@/core/storage/storage.service';

const BATCH_SIZE = 100;
const MAX_BATCHES_PER_RUN = 50;
/** Concurrent S3 deletes per batch. */
const DELETE_CONCURRENCY = 8;
/** A claimed row is re-offered if its instance dies before finishing. */
const PURGE_LEASE_SECONDS = 300;

interface ClaimedRecord {
  id: string;
  fileId: string | null;
  purgeAttempts: number;
}

@Injectable()
export class TransformationHistoryCleanupService {
  private readonly logger = new Logger(
    TransformationHistoryCleanupService.name,
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  @Cron(CronExpression.EVERY_HOUR)
  async purgeExpired(): Promise<void> {
    try {
      let purged = 0;
      for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch += 1) {
        const { claimed, removed } = await this.purgeBatch();
        purged += removed;
        // Failing rows back off, so they no longer end up at the head of the
        // next claim: keep going until a short (or empty) batch.
        if (claimed < BATCH_SIZE) break;
      }
      if (purged > 0) {
        this.logger.log(`Purged ${purged} expired transformation record(s)`);
      }
    } catch (error) {
      this.logger.error(
        `Expired history purge failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * 1. Claim a batch with a lease (one short statement; rows are taken with
   *    FOR UPDATE SKIP LOCKED so instances get disjoint batches).
   * 2. Delete the S3 objects with no transaction or row lock held.
   * 3. Delete the rows whose object is gone; rows that failed get a backoff
   *    so a few poisoned rows cannot starve the ones behind them.
   */
  async purgeBatch(): Promise<{ claimed: number; removed: number }> {
    const batch = await this.prisma.$queryRaw<ClaimedRecord[]>`
      WITH picked AS MATERIALIZED (
        SELECT "id" FROM "TransformationHistory"
        WHERE "expiresAt" < now()
          AND ("purgeLockedUntil" IS NULL OR "purgeLockedUntil" < now())
          AND ("purgeNextAttemptAt" IS NULL OR "purgeNextAttemptAt" <= now())
        ORDER BY "expiresAt"
        LIMIT ${BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "TransformationHistory" AS h
      SET "purgeLockedUntil" = now() + make_interval(secs => ${PURGE_LEASE_SECONDS}),
          "purgeAttempts" = h."purgeAttempts" + 1
      FROM picked
      WHERE h."id" = picked."id"
      RETURNING h."id", h."fileId", h."purgeAttempts"`;

    const outcomes = await mapWithConcurrency(
      batch,
      DELETE_CONCURRENCY,
      async (record) => {
        if (!record.fileId) return true;
        try {
          await this.storage.delete(record.fileId);
          return true;
        } catch (error) {
          this.logger.error(
            `Failed to delete expired transformation file ${record.fileId} (attempt ${record.purgeAttempts}): ${String(error)}`,
          );
          return false;
        }
      },
    );

    const deletable = batch.filter((_, index) => outcomes[index]);
    const failed = batch.filter((_, index) => !outcomes[index]);

    if (deletable.length > 0) {
      await this.prisma.transformationHistory.deleteMany({
        where: { id: { in: deletable.map((record) => record.id) } },
      });
    }
    for (const record of failed) {
      await this.prisma.transformationHistory.updateMany({
        where: { id: record.id },
        data: {
          purgeLockedUntil: null,
          purgeNextAttemptAt: backoffDate(record.purgeAttempts),
        },
      });
    }
    return { claimed: batch.length, removed: deletable.length };
  }
}

/** Runs `fn` over `items` with at most `limit` in flight; keeps result order. */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => worker()),
  );
  return results;
}
