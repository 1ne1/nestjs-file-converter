import { Logger } from '@nestjs/common';

import { PrismaService } from '@/core/database/prisma.service';

type JobTable =
  | 'UserDeletionJob'
  | 'StorageCleanupJob'
  | 'TransformationSaveJob';

export const JOB_LEASE_SECONDS = 300;
export const JOB_MAX_ATTEMPTS = 5;

const logger = new Logger('Jobs');

/**
 * Keeps a long-running job's lease alive. The lease is 300s, but erasing a
 * user with a large history can take longer, and an expired lease lets another
 * instance claim the same job while this one is still working. Extends only
 * while this worker still owns the attempt; returns a function that stops it.
 */
export function startHeartbeat(
  prisma: PrismaService,
  table: JobTable,
  job: { id: string; attempts: number },
  options: { leaseSeconds?: number; intervalMs?: number } = {},
): () => void {
  const leaseSeconds = options.leaseSeconds ?? JOB_LEASE_SECONDS;
  const intervalMs = options.intervalMs ?? (leaseSeconds * 1000) / 3;
  const timer = setInterval(() => {
    prisma
      .$executeRawUnsafe(
        `UPDATE "${table}"
         SET "lockedUntil" = now() + make_interval(secs => $1)
         WHERE "id" = $2 AND "status" = 'RUNNING' AND "attempts" = $3`,
        leaseSeconds,
        job.id,
        job.attempts,
      )
      .catch((error: unknown) => {
        logger.warn(
          `${table} ${job.id} lease renewal failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

export interface ClaimOptions<T> {
  /**
   * Called with jobs whose worker died (lease expired) on their final
   * attempt. They are already marked FAILED; use this for table-specific
   * cleanup. Failures are logged and do not stop the claim.
   */
  onExhausted?: (jobs: T[]) => Promise<void>;
}

/**
 * Atomically claims due jobs for this worker. `FOR UPDATE SKIP LOCKED` lets
 * any number of instances poll concurrently without double-processing. The
 * selection is a MATERIALIZED CTE joined by the UPDATE rather than an `id IN
 * (SELECT ... LIMIT)` subquery, so it runs exactly once per statement. With
 * the subquery form, six parallel claimers were seen on CI to return
 * 10,10,0,0,0,12 rows for a limit of 10 (one claimer over its limit, jobs
 * left unclaimed); the cause was inferred, not reproduced locally. The
 * lease re-offers jobs whose worker died mid-run, up to JOB_MAX_ATTEMPTS:
 * a job that keeps crashing its worker is failed (and logged as an alert)
 * instead of being re-claimed forever.
 */
export async function claimJobs<T extends { id: string }>(
  prisma: PrismaService,
  table: JobTable,
  limit: number,
  options: ClaimOptions<T> = {},
): Promise<T[]> {
  // `table` is a closed union of literals, never user input.
  const exhausted = await prisma.$queryRawUnsafe<T[]>(
    `WITH picked AS MATERIALIZED (
       SELECT "id" FROM "${table}"
       WHERE "status" = 'RUNNING' AND "lockedUntil" < now() AND "attempts" >= $1
       FOR UPDATE SKIP LOCKED
     )
     UPDATE "${table}" AS j
     SET "status" = 'FAILED',
         "lockedUntil" = NULL,
         "lastError" = 'Worker lease expired on the final attempt'
     FROM picked
     WHERE j."id" = picked."id"
     RETURNING j.*`,
    JOB_MAX_ATTEMPTS,
  );
  for (const job of exhausted) {
    logger.error(
      `ALERT ${table} ${job.id} failed permanently: its worker died on every one of ${JOB_MAX_ATTEMPTS} attempts`,
    );
  }
  if (exhausted.length > 0 && options.onExhausted) {
    await options.onExhausted(exhausted).catch((error: unknown) => {
      logger.error(
        `${table} exhausted-job cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  return prisma.$queryRawUnsafe<T[]>(
    `WITH picked AS MATERIALIZED (
       SELECT "id" FROM "${table}"
       WHERE ("status" = 'PENDING' AND "nextAttemptAt" <= now())
          OR ("status" = 'RUNNING' AND "lockedUntil" < now() AND "attempts" < $3)
       ORDER BY "nextAttemptAt"
       LIMIT $2
       FOR UPDATE SKIP LOCKED
     )
     UPDATE "${table}" AS j
     SET "status" = 'RUNNING',
         "attempts" = j."attempts" + 1,
         "lockedUntil" = now() + make_interval(secs => $1)
     FROM picked
     WHERE j."id" = picked."id"
     RETURNING j.*`,
    JOB_LEASE_SECONDS,
    limit,
    JOB_MAX_ATTEMPTS,
  );
}

/** Exponential backoff: 30s, 60s, 120s, ... capped at 1h. */
export function backoffDate(attempts: number): Date {
  const seconds = Math.min(30 * 2 ** Math.max(attempts - 1, 0), 3600);
  return new Date(Date.now() + seconds * 1000);
}
