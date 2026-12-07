import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';

import { PrismaService } from '@/core/database/prisma.service';
import {
  JOB_MAX_ATTEMPTS,
  backoffDate,
  claimJobs,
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
      try {
        await this.registry.eraseAll(job.userId);
        await this.prisma.userDeletionJob.update({
          where: { id: job.id },
          data: {
            status: JobStatus.DONE,
            completedAt: new Date(),
            lastError: null,
          },
        });
        this.logger.log(`User ${job.userId} erased (job ${job.id})`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const exhausted = job.attempts >= JOB_MAX_ATTEMPTS;
        this.logger.error(
          `Erasure of user ${job.userId} failed (attempt ${job.attempts}): ${message}`,
        );
        await this.prisma.userDeletionJob.update({
          where: { id: job.id },
          data: {
            status: exhausted ? JobStatus.FAILED : JobStatus.PENDING,
            nextAttemptAt: backoffDate(job.attempts),
            lastError: message.slice(0, 500),
          },
        });
      }
    }

    return jobs.length;
  }
}
