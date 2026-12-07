import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';

import { PrismaService } from '@/core/database/prisma.service';
import { StorageService } from '@/core/storage/storage.service';

const BATCH_SIZE = 100;
const MAX_BATCHES_PER_RUN = 50;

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
        // Stop on a short batch, or when nothing could be removed (storage down).
        if (claimed < BATCH_SIZE || removed === 0) break;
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
   * Rows are claimed with FOR UPDATE SKIP LOCKED, so concurrent instances
   * take disjoint batches. A row is deleted only after its object is gone;
   * rows whose storage delete failed stay and are retried next run.
   */
  private async purgeBatch(): Promise<{ claimed: number; removed: number }> {
    return this.prisma.$transaction(
      async (tx) => {
        const batch = await tx.$queryRaw<
          { id: string; fileId: string | null }[]
        >`SELECT "id", "fileId" FROM "TransformationHistory"
          WHERE "expiresAt" < now()
          ORDER BY "expiresAt"
          LIMIT ${BATCH_SIZE}
          FOR UPDATE SKIP LOCKED`;

        const deletable: string[] = [];
        for (const record of batch) {
          if (record.fileId) {
            try {
              await this.storage.delete(record.fileId);
            } catch (error) {
              this.logger.error(
                `Failed to delete expired transformation file ${record.fileId}: ${String(error)}`,
              );
              continue;
            }
          }
          deletable.push(record.id);
        }

        if (deletable.length > 0) {
          await tx.transformationHistory.deleteMany({
            where: { id: { in: deletable } },
          });
        }
        return { claimed: batch.length, removed: deletable.length };
      },
      { timeout: 120_000, maxWait: 10_000 },
    );
  }
}
