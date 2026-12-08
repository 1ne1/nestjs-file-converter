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

  /** Jobs claimed per round; each holds its payload in memory. */
  private static readonly BATCH = 10;
  /** Uploads in flight at once within a round. */
  private static readonly UPLOAD_CONCURRENCY = 5;
  /** Keep draining within one tick, but stop before the next tick starts. */
  private static readonly TICK_BUDGET_MS = 4_000;

  private ticking = false;

  @Interval(5_000)
  async tick(): Promise<void> {
    // A slow store must not stack overlapping ticks on top of each other.
    if (this.ticking) return;
    this.ticking = true;
    try {
      const deadline = Date.now() + TransformationSaveService.TICK_BUDGET_MS;
      let claimed: number;
      do {
        claimed = await this.processDue(TransformationSaveService.BATCH);
      } while (
        claimed === TransformationSaveService.BATCH &&
        Date.now() < deadline
      );
    } catch (error) {
      this.logger.error(
        `Save outbox tick failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.ticking = false;
    }
  }

  async processDue(limit = 5): Promise<number> {
    const jobs = await claimJobs<ClaimedSaveJob>(
      this.prisma,
      'TransformationSaveJob',
      limit,
      {
        // A worker that died on the final attempt: same terminal outcome as a
        // caught failure on the final attempt.
        onExhausted: async (dead) => {
          for (const job of dead) await this.failTerminally(job);
        },
      },
    );

    let next = 0;
    const lane = async (): Promise<void> => {
      while (next < jobs.length) {
        await this.processOne(jobs[next++]);
      }
    };
    await Promise.all(
      Array.from(
        {
          length: Math.min(
            TransformationSaveService.UPLOAD_CONCURRENCY,
            jobs.length,
          ),
        },
        lane,
      ),
    );
    return jobs.length;
  }

  private async processOne(job: ClaimedSaveJob): Promise<void> {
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

  /**
   * Gives up on a save: the history row records FAILED without a file, and
   * the object that may already have been uploaded is queued for deletion in
   * the same transaction, so a failed save never leaves an orphan in storage.
   */
  private async failTerminally(
    job: { id: string; historyId: string; storageKey: string },
    /** The attempt this worker owns; omitted for jobs the reaper already failed. */
    attempt?: number,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.transformationSaveJob.deleteMany({
        where:
          attempt === undefined
            ? { id: job.id }
            : { id: job.id, status: JobStatus.RUNNING, attempts: attempt },
      });
      // Someone else owns the job now (our lease expired): not ours to fail.
      if (count === 0) return;

      await tx.transformationHistory.updateMany({
        where: { id: job.historyId },
        data: { saveState: SaveState.FAILED, fileId: null },
      });
      await tx.storageCleanupJob.create({
        data: { storageKey: job.storageKey },
      });
    });
  }

  private async handleFailure(job: ClaimedSaveJob, error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    this.logger.warn(
      `Saving ${job.storageKey} failed (attempt ${job.attempts}): ${message}`,
    );

    if (job.attempts >= JOB_MAX_ATTEMPTS) {
      await this.failTerminally(job, job.attempts);
      return;
    }

    // Only the worker that still owns this attempt may reschedule it.
    await this.prisma.transformationSaveJob.updateMany({
      where: { id: job.id, status: JobStatus.RUNNING, attempts: job.attempts },
      data: {
        status: JobStatus.PENDING,
        nextAttemptAt: backoffDate(job.attempts),
        lastError: message.slice(0, 500),
      },
    });
  }
}
