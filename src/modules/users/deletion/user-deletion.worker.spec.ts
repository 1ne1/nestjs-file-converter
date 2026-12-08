import { JOB_MAX_ATTEMPTS } from '@/core/jobs/claim-jobs';
import { JobStatus } from '@/generated/prisma/client';

import { UserDeletionWorker } from './user-deletion.worker';

describe('UserDeletionWorker', () => {
  let prisma: any;
  let registry: { eraseAll: jest.Mock };
  let worker: UserDeletionWorker;

  const claim = (jobs: unknown[]) => {
    prisma.$queryRawUnsafe
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(jobs);
  };

  beforeEach(() => {
    prisma = {
      $queryRawUnsafe: jest.fn(),
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      userDeletionJob: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    registry = { eraseAll: jest.fn().mockResolvedValue(undefined) };
    worker = new UserDeletionWorker(prisma, registry as never);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('erases the user and marks the job DONE', async () => {
    claim([{ id: 'j1', userId: 'u1', attempts: 1 }]);

    expect(await worker.processDue()).toBe(1);

    expect(registry.eraseAll).toHaveBeenCalledWith('u1');
    expect(prisma.userDeletionJob.updateMany).toHaveBeenCalledWith({
      where: { id: 'j1', status: JobStatus.RUNNING, attempts: 1 },
      data: {
        status: JobStatus.DONE,
        completedAt: expect.any(Date),
        lockedUntil: null,
        lastError: null,
      },
    });
  });

  it('keeps renewing the lease while the erasure runs, and stops afterwards', async () => {
    jest.useFakeTimers();
    try {
      claim([{ id: 'j1', userId: 'u1', attempts: 3 }]);
      let finish!: () => void;
      registry.eraseAll.mockReturnValue(
        new Promise<void>((resolve) => (finish = resolve)),
      );

      const processing = worker.processDue();
      await jest.advanceTimersByTimeAsync(100_000); // lease 300s / 3
      expect(prisma.$executeRawUnsafe).toHaveBeenCalledTimes(1);
      expect(prisma.$executeRawUnsafe.mock.calls[0].slice(1)).toEqual([
        300,
        'j1',
        3,
      ]);
      await jest.advanceTimersByTimeAsync(100_000);
      expect(prisma.$executeRawUnsafe).toHaveBeenCalledTimes(2);

      finish();
      await processing;
      await jest.advanceTimersByTimeAsync(500_000);
      expect(prisma.$executeRawUnsafe).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops renewing the lease when the erasure fails', async () => {
    jest.useFakeTimers();
    try {
      claim([{ id: 'j1', userId: 'u1', attempts: 1 }]);
      registry.eraseAll.mockRejectedValue(new Error('boom'));

      await worker.processDue();
      await jest.advanceTimersByTimeAsync(500_000);

      expect(prisma.$executeRawUnsafe).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('re-queues a failed job with backoff', async () => {
    claim([{ id: 'j1', userId: 'u1', attempts: 2 }]);
    registry.eraseAll.mockRejectedValue(new Error('s3 down'));

    await worker.processDue();

    const data = prisma.userDeletionJob.updateMany.mock.calls[0][0].data;
    expect(data.status).toBe(JobStatus.PENDING);
    expect(data.lastError).toBe('s3 down');
    expect(data.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('gives up with FAILED after the attempt budget is spent', async () => {
    claim([{ id: 'j1', userId: 'u1', attempts: JOB_MAX_ATTEMPTS }]);
    registry.eraseAll.mockRejectedValue('weird');

    await worker.processDue();

    expect(prisma.userDeletionJob.updateMany.mock.calls[0][0].data.status).toBe(
      JobStatus.FAILED,
    );
  });

  it('does nothing when no job is due', async () => {
    claim([]);
    expect(await worker.processDue()).toBe(0);
    expect(registry.eraseAll).not.toHaveBeenCalled();
  });

  it('tick never throws', async () => {
    prisma.$queryRawUnsafe.mockRejectedValue(new Error('db down'));
    await expect(worker.tick()).resolves.toBeUndefined();
  });
});

describe('UserDeletionWorker lease ownership', () => {
  it('does not overwrite state when its lease was taken over', async () => {
    const warn = jest.fn();
    const prisma: any = {
      $queryRawUnsafe: jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'j1', userId: 'u1', attempts: 2 }]),
      userDeletionJob: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const worker = new UserDeletionWorker(prisma, {
      eraseAll: jest.fn().mockResolvedValue(undefined),
    } as never);
    (worker as any).logger = { log: jest.fn(), warn, error: jest.fn() };

    await worker.processDue();

    // Guarded by (status RUNNING, attempts) so a stale worker matches nothing.
    expect(prisma.userDeletionJob.updateMany.mock.calls[0][0].where).toEqual({
      id: 'j1',
      status: JobStatus.RUNNING,
      attempts: 2,
    });
    expect(warn).toHaveBeenCalled();
  });

  it('raises an ALERT when the job fails permanently', async () => {
    const error = jest.fn();
    const prisma: any = {
      $queryRawUnsafe: jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          { id: 'j1', userId: 'u1', attempts: JOB_MAX_ATTEMPTS },
        ]),
      userDeletionJob: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const worker = new UserDeletionWorker(prisma, {
      eraseAll: jest.fn().mockRejectedValue(new Error('boom')),
    } as never);
    (worker as any).logger = { log: jest.fn(), warn: jest.fn(), error };

    await worker.processDue();

    expect(error.mock.calls[0][0]).toMatch(/^ALERT deletion job j1/);
  });
});
