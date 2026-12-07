import { JobStatus } from '@/generated/prisma/client';

import { UserDeletionWorker } from './user-deletion.worker';

describe('UserDeletionWorker', () => {
  let prisma: any;
  let registry: { eraseAll: jest.Mock };
  let worker: UserDeletionWorker;

  const claim = (jobs: unknown[]) => {
    prisma.$queryRawUnsafe.mockResolvedValue(jobs);
  };

  beforeEach(() => {
    prisma = {
      $queryRawUnsafe: jest.fn(),
      userDeletionJob: { update: jest.fn() },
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
    expect(prisma.userDeletionJob.update).toHaveBeenCalledWith({
      where: { id: 'j1' },
      data: expect.objectContaining({ status: JobStatus.DONE }),
    });
  });

  it('re-queues a failed job with backoff', async () => {
    claim([{ id: 'j1', userId: 'u1', attempts: 2 }]);
    registry.eraseAll.mockRejectedValue(new Error('s3 down'));

    await worker.processDue();

    const data = prisma.userDeletionJob.update.mock.calls[0][0].data;
    expect(data.status).toBe(JobStatus.PENDING);
    expect(data.lastError).toBe('s3 down');
    expect(data.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('gives up with FAILED after the attempt budget is spent', async () => {
    claim([{ id: 'j1', userId: 'u1', attempts: 5 }]);
    registry.eraseAll.mockRejectedValue('weird');

    await worker.processDue();

    expect(prisma.userDeletionJob.update.mock.calls[0][0].data.status).toBe(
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
