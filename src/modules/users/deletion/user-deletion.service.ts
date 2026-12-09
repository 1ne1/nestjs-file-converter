import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';

import { PrismaService } from '@/core/database/prisma.service';
import { JobStatus, Prisma, UserStatus } from '@/generated/prisma/client';
import { AdminInvariantService } from '@/modules/rbac/admin-invariant.service';

export type DeletionState = 'deleting' | 'deleted' | 'failed';

export interface DeletionJobView {
  jobId: string;
  userId: string;
  status: DeletionState;
  createdAt: Date;
  completedAt: Date | null;
}

function toState(status: JobStatus): DeletionState {
  if (status === JobStatus.DONE) return 'deleted';
  if (status === JobStatus.FAILED) return 'failed';
  return 'deleting';
}

function toView(job: {
  id: string;
  userId: string;
  status: JobStatus;
  createdAt: Date;
  completedAt: Date | null;
}): DeletionJobView {
  return {
    jobId: job.id,
    userId: job.userId,
    status: toState(job.status),
    createdAt: job.createdAt,
    completedAt: job.completedAt,
  };
}

@Injectable()
export class UserDeletionService {
  private readonly logger = new Logger(UserDeletionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly adminInvariant: AdminInvariantService,
  ) {}

  /**
   * Marks the user DELETING (which ends their sessions, since the auth guard
   * only admits ACTIVE users) and queues the erasure job. Replays with the
   * same Idempotency-Key return the original job. A job that exhausted its
   * attempts (FAILED) is reset to PENDING when deletion is requested again.
   *
   * `inTx` runs in the same transaction after the job exists, and any error
   * it (or the last-admin check) throws rolls everything back: this is how a
   * confirmed challenge is consumed atomically with the deletion.
   */
  async start(
    userId: string,
    actorUserId: string,
    idempotencyKey?: string,
    inTx?: (tx: Prisma.TransactionClient, job: { id: string }) => Promise<void>,
  ): Promise<{ job: DeletionJobView; created: boolean; resumed: boolean }> {
    const result = await this.adminInvariant.guarded(async (tx) => {
      if (idempotencyKey) {
        const replay = await tx.userDeletionJob.findUnique({
          where: { userId_idempotencyKey: { userId, idempotencyKey } },
        });
        if (replay) return { job: replay, created: false, resumed: false };
      }

      const user = await tx.user.findUnique({ where: { id: userId } });
      if (!user || user.status === UserStatus.DELETED) {
        throw new NotFoundException('User not found');
      }
      if (user.status === UserStatus.DELETING) {
        const latest = await tx.userDeletionJob.findFirst({
          where: { userId },
          orderBy: { createdAt: 'desc' },
        });
        if (latest?.status === JobStatus.FAILED) {
          const job = await tx.userDeletionJob.update({
            where: { id: latest.id },
            data: {
              status: JobStatus.PENDING,
              attempts: 0,
              lockedUntil: null,
              nextAttemptAt: new Date(),
            },
          });
          await inTx?.(tx, job);
          return { job, created: false, resumed: true };
        }
        throw new ConflictException({
          statusCode: 409,
          code: 'deletion_in_progress',
          message: 'Deletion of this user is already in progress',
        });
      }

      await tx.user.update({
        where: { id: userId },
        data: { status: UserStatus.DELETING },
      });
      const job = await tx.userDeletionJob.create({
        data: { userId, idempotencyKey },
      });
      await inTx?.(tx, job);
      return { job, created: true, resumed: false };
    });

    if (result.created) {
      this.logger.log(
        `Deletion job ${result.job.id} queued for user ${userId} by user ${actorUserId}`,
      );
    }
    if (result.resumed) {
      this.logger.warn(
        `Failed deletion job ${result.job.id} for user ${userId} reset to PENDING by user ${actorUserId}`,
      );
    }
    return {
      job: toView(result.job),
      created: result.created,
      resumed: result.resumed,
    };
  }

  async getStatus(userId: string, jobId?: string): Promise<DeletionJobView> {
    const job = await this.prisma.userDeletionJob.findFirst({
      where: { userId, ...(jobId ? { id: jobId } : {}) },
      orderBy: { createdAt: 'desc' },
    });
    if (!job) {
      throw new NotFoundException('Deletion job not found');
    }
    return toView(job);
  }
}
