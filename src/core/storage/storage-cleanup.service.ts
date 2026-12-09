import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';

import { PrismaService } from '@/core/database/prisma.service';
import {
  JOB_MAX_ATTEMPTS,
  backoffDate,
  claimJobs,
} from '@/core/jobs/claim-jobs';
import { JobStatus, Prisma } from '@/generated/prisma/client';

import { StorageService } from './storage.service';

interface ClaimedCleanupJob {
  id: string;
  storageKey: string;
  attempts: number;
}

/**
 * Durable "delete this object later" queue. Replaced avatars and any other
 * orphaned objects are enqueued in the same transaction that orphaned them,
 * so a crash can never leave an object nobody will clean up.
 */
@Injectable()
export class StorageCleanupService {
  private readonly logger = new Logger(StorageCleanupService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  async enqueue(
    keys: string[],
    db: Pick<Prisma.TransactionClient, 'storageCleanupJob'> = this.prisma,
  ): Promise<void> {
    if (keys.length === 0) return;
    await db.storageCleanupJob.createMany({
      data: keys.map((storageKey) => ({ storageKey })),
    });
  }

  /** Jobs claimed per round. */
  private static readonly BATCH = 50;
  /** Deletes in flight at once within a round. */
  private static readonly CONCURRENCY = 10;
  /** Keep draining within one tick, but stop before the next one starts. */
  private static readonly TICK_BUDGET_MS = 8_000;

  private ticking = false;

  @Interval(10_000)
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const deadline = Date.now() + StorageCleanupService.TICK_BUDGET_MS;
      let claimed: number;
      do {
        claimed = await this.processDue(StorageCleanupService.BATCH);
      } while (
        claimed === StorageCleanupService.BATCH &&
        Date.now() < deadline
      );
    } catch (error) {
      this.logger.error(
        `Storage cleanup tick failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.ticking = false;
    }
  }

  async processDue(limit = 20): Promise<number> {
    const jobs = await claimJobs<ClaimedCleanupJob>(
      this.prisma,
      'StorageCleanupJob',
      limit,
    );

    let next = 0;
    const lane = async (): Promise<void> => {
      while (next < jobs.length) {
        await this.processOne(jobs[next++]);
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(StorageCleanupService.CONCURRENCY, jobs.length) },
        lane,
      ),
    );

    return jobs.length;
  }

  private async processOne(job: ClaimedCleanupJob): Promise<void> {
    try {
      await this.storage.delete(job.storageKey);
      await this.prisma.storageCleanupJob.delete({ where: { id: job.id } });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const exhausted = job.attempts >= JOB_MAX_ATTEMPTS;
      this.logger.warn(
        `Cleanup of ${job.storageKey} failed (attempt ${job.attempts}): ${message}`,
      );
      await this.prisma.storageCleanupJob.update({
        where: { id: job.id },
        data: {
          status: exhausted ? JobStatus.FAILED : JobStatus.PENDING,
          nextAttemptAt: backoffDate(job.attempts),
          lastError: message.slice(0, 500),
        },
      });
    }
  }
}
