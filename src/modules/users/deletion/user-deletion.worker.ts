import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';

import { PrismaService } from '@/core/database/prisma.service';
import {
  JOB_MAX_ATTEMPTS,
  backoffDate,
  claimJobs,
  startHeartbeat,
} from '@/core/jobs/claim-jobs';
import { JobStatus } from '@/generated/prisma/client';

import { UserErasureRegistry } from './user-eraser';

interface ClaimedDeletionJob {
  id: string;
  userId: string;
  attempts: number;
}

@Injectable()
export class UserDeletionWorker {
  private readonly logger = new Logger(UserDeletionWorker.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: UserErasureRegistry,
  ) {}

  @Interval(5000)
  async tick(): Promise<void> {
    try {
      await this.processDue();
    } catch (error) {
      this.logger.error(
        `Deletion worker tick failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async processDue(limit = 5): Promise<number> {
    const jobs = await claimJobs<ClaimedDeletionJob>(
      this.prisma,
      'UserDeletionJob',
      limit,
    );

    for (const job of jobs) {
      // Only the worker that still owns this attempt may record its outcome:
      // a stale worker must not overwrite a newer worker's state.
      const owned = {
        id: job.id,
        status: JobStatus.RUNNING,
        attempts: job.attempts,
      };
      const stopHeartbeat = startHeartbeat(this.prisma, 'UserDeletionJob', job);
      try {
        await this.registry.eraseAll(job.userId);
        stopHeartbeat();
        const { count } = await this.prisma.userDeletionJob.updateMany({
          where: owned,
          data: {
            status: JobStatus.DONE,
            completedAt: new Date(),
            lockedUntil: null,
            lastError: null,
          },
        });
        if (count === 0) {
          this.logger.warn(
            `Deletion job ${job.id} finished after its lease was taken over; leaving the newer attempt's state`,
          );
          continue;
        }
        this.logger.log(`User ${job.userId} erased (job ${job.id})`);
      } catch (error) {
        stopHeartbeat();
        const message = error instanceof Error ? error.message : String(error);
        const exhausted = job.attempts >= JOB_MAX_ATTEMPTS;
        if (exhausted) {
          this.logger.error(
            `ALERT deletion job ${job.id} for user ${job.userId} FAILED permanently after ${job.attempts} attempts: ${message}. The user stays DELETING until the deletion is retried (DELETE /users/${job.userId} as an administrator).`,
          );
        } else {
          this.logger.error(
            `Erasure of user ${job.userId} failed (attempt ${job.attempts}): ${message}`,
          );
        }
        await this.prisma.userDeletionJob.updateMany({
          where: owned,
          data: {
            status: exhausted ? JobStatus.FAILED : JobStatus.PENDING,
            lockedUntil: null,
            nextAttemptAt: backoffDate(job.attempts),
            lastError: message.slice(0, 500),
          },
        });
      }
    }

    return jobs.length;
  }
}
