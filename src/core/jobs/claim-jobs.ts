import { PrismaService } from '@/core/database/prisma.service';

type JobTable =
  | 'UserDeletionJob'
  | 'StorageCleanupJob'
  | 'TransformationSaveJob';

export const JOB_LEASE_SECONDS = 300;
export const JOB_MAX_ATTEMPTS = 5;

/**
 * Atomically claims due jobs for this worker. `FOR UPDATE SKIP LOCKED` lets
 * any number of instances poll concurrently without double-processing, and
 * the lease re-offers jobs whose worker died mid-run.
 */
export async function claimJobs<T extends { id: string }>(
  prisma: PrismaService,
  table: JobTable,
  limit: number,
): Promise<T[]> {
  // `table` is a closed union of literals, never user input.
  return prisma.$queryRawUnsafe<T[]>(
    `UPDATE "${table}"
     SET "status" = 'RUNNING',
         "attempts" = "attempts" + 1,
         "lockedUntil" = now() + make_interval(secs => $1)
     WHERE "id" IN (
       SELECT "id" FROM "${table}"
       WHERE ("status" = 'PENDING' AND "nextAttemptAt" <= now())
          OR ("status" = 'RUNNING' AND "lockedUntil" < now())
       ORDER BY "nextAttemptAt"
       LIMIT $2
       FOR UPDATE SKIP LOCKED
     )
     RETURNING *`,
    JOB_LEASE_SECONDS,
    limit,
  );
}

/** Exponential backoff: 30s, 60s, 120s, ... capped at 1h. */
export function backoffDate(attempts: number): Date {
  const seconds = Math.min(30 * 2 ** Math.max(attempts - 1, 0), 3600);
  return new Date(Date.now() + seconds * 1000);
}
