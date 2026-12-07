import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';

import { PrismaService } from '@/core/database/prisma.service';
import {
  JOB_MAX_ATTEMPTS,
  backoffDate,
  claimJobs,
} from '@/core/jobs/claim-jobs';
import { StorageService } from '@/core/storage/storage.service';
import { JobStatus, SaveState } from '@/generated/prisma/client';

interface ClaimedSaveJob {
  id: string;
  historyId: string;
  storageKey: string;
  contentType: string;
  payload: Uint8Array;
  attempts: number;
}

/**
 * Outbox worker for `save=true`: uploads queued results with lease-based
 * claiming and exponential backoff, then flips the history row to SAVED.
 */
@Injectable()
export class TransformationSaveService {
  private readonly logger = new Logger(TransformationSaveService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  @Interval(5_000)
  async tick(): Promise<void> {
    try {
      await this.processDue();
    } catch (error) {
      this.logger.error(
        `Save outbox tick failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async processDue(limit = 5): Promise<number> {
    const jobs = await claimJobs<ClaimedSaveJob>(
      this.prisma,
      'TransformationSaveJob',
      limit,
    );

    for (const job of jobs) {
      try {
        await this.storage.upload(
          job.storageKey,
          Buffer.from(job.payload),
          job.contentType,
        );
        const { count } = await this.prisma.transformationHistory.updateMany({
          where: { id: job.historyId },
          data: { saveState: SaveState.SAVED },
        });
        if (count === 0) {
          // The row vanished (user erased / expired) while uploading.
          await this.storage.delete(job.storageKey);
        }
        await this.prisma.transformationSaveJob.deleteMany({
          where: { id: job.id },
        });
      } catch (error) {
        await this.handleFailure(job, error);
      }
    }
    return jobs.length;
  }

  private async handleFailure(job: ClaimedSaveJob, error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    this.logger.warn(
      `Saving ${job.storageKey} failed (attempt ${job.attempts}): ${message}`,
    );

    if (job.attempts >= JOB_MAX_ATTEMPTS) {
      await this.prisma.$transaction([
        this.prisma.transformationHistory.updateMany({
          where: { id: job.historyId },
          data: { saveState: SaveState.FAILED, fileId: null },
        }),
        this.prisma.transformationSaveJob.deleteMany({ where: { id: job.id } }),
      ]);
      return;
    }

    await this.prisma.transformationSaveJob.update({
      where: { id: job.id },
      data: {
        status: JobStatus.PENDING,
        nextAttemptAt: backoffDate(job.attempts),
        lastError: message.slice(0, 500),
      },
    });
  }
}
