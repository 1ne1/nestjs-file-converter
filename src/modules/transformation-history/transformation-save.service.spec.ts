import { PrismaService } from '@/core/database/prisma.service';
import { JOB_MAX_ATTEMPTS } from '@/core/jobs/claim-jobs';
import { StorageService } from '@/core/storage/storage.service';

import { TransformationSaveService } from './transformation-save.service';

jest.mock('@/core/jobs/claim-jobs', () => ({
  ...jest.requireActual('@/core/jobs/claim-jobs'),
  claimJobs: jest.fn(),
}));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { claimJobs } = require('@/core/jobs/claim-jobs') as {
  claimJobs: jest.Mock;
};

describe('TransformationSaveService', () => {
  let prisma: {
    transformationHistory: { updateMany: jest.Mock };
    transformationSaveJob: { deleteMany: jest.Mock; updateMany: jest.Mock };
    storageCleanupJob: { create: jest.Mock };
    $transaction: jest.Mock;
  };
  let storage: { upload: jest.Mock; delete: jest.Mock };
  let service: TransformationSaveService;

  const job = (attempts = 1) => ({
    id: 'job-1',
    historyId: 'h-1',
    storageKey: 'transformations/u/1.json',
    contentType: 'application/json',
    payload: new Uint8Array([1, 2, 3]),
    attempts,
  });

  beforeEach(() => {
    prisma = {
      transformationHistory: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      transformationSaveJob: {
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      storageCleanupJob: { create: jest.fn().mockResolvedValue(undefined) },
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) =>
      fn(prisma),
    );
    storage = {
      upload: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    service = new TransformationSaveService(
      prisma as unknown as PrismaService,
      storage as unknown as StorageService,
    );
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('uploads the payload, marks the row SAVED and drops the job', async () => {
    claimJobs.mockResolvedValue([job()]);

    await expect(service.processDue()).resolves.toBe(1);

    expect(storage.upload).toHaveBeenCalledWith(
      'transformations/u/1.json',
      Buffer.from([1, 2, 3]),
      'application/json',
    );
    expect(prisma.transformationHistory.updateMany).toHaveBeenCalledWith({
      where: { id: 'h-1' },
      data: { saveState: 'SAVED' },
    });
    expect(prisma.transformationSaveJob.deleteMany).toHaveBeenCalled();
  });

  it('removes the uploaded object when the history row is already gone', async () => {
    claimJobs.mockResolvedValue([job()]);
    prisma.transformationHistory.updateMany.mockResolvedValue({ count: 0 });

    await service.processDue();

    expect(storage.delete).toHaveBeenCalledWith('transformations/u/1.json');
  });

  it('reschedules with backoff after a failed upload', async () => {
    claimJobs.mockResolvedValue([job(2)]);
    storage.upload.mockRejectedValue(new Error('s3 down'));

    await service.processDue();

    const arg = prisma.transformationSaveJob.updateMany.mock.calls[0][0];
    // Only the worker that still owns this attempt may reschedule it.
    expect(arg.where).toEqual({ id: 'job-1', status: 'RUNNING', attempts: 2 });
    expect(arg.data.status).toBe('PENDING');
    expect(arg.data.lastError).toBe('s3 down');
    expect(arg.data.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('marks the history row FAILED once attempts are exhausted', async () => {
    claimJobs.mockResolvedValue([job(JOB_MAX_ATTEMPTS)]);
    storage.upload.mockRejectedValue(new Error('s3 down'));

    await service.processDue();

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.transformationSaveJob.deleteMany).toHaveBeenCalledWith({
      where: { id: 'job-1', status: 'RUNNING', attempts: JOB_MAX_ATTEMPTS },
    });
    expect(prisma.transformationHistory.updateMany).toHaveBeenCalledWith({
      where: { id: 'h-1' },
      data: { saveState: 'FAILED', fileId: null },
    });
    // The possibly-uploaded object is queued for deletion in that transaction.
    expect(prisma.storageCleanupJob.create).toHaveBeenCalledWith({
      data: { storageKey: 'transformations/u/1.json' },
    });
  });

  it('does not fail a job whose lease another worker has taken over', async () => {
    claimJobs.mockResolvedValue([job(JOB_MAX_ATTEMPTS)]);
    storage.upload.mockRejectedValue(new Error('s3 down'));
    prisma.transformationSaveJob.deleteMany.mockResolvedValue({ count: 0 });

    await service.processDue();

    expect(prisma.transformationHistory.updateMany).not.toHaveBeenCalled();
    expect(prisma.storageCleanupJob.create).not.toHaveBeenCalled();
  });

  it('does not reschedule a job whose lease another worker has taken over', async () => {
    claimJobs.mockResolvedValue([job(2)]);
    storage.upload.mockRejectedValue(new Error('s3 down'));
    prisma.transformationSaveJob.updateMany.mockResolvedValue({ count: 0 });

    await expect(service.processDue()).resolves.toBe(1);
  });

  it('tick never throws', async () => {
    claimJobs.mockRejectedValue(new Error('db down'));
    await expect(service.tick()).resolves.toBeUndefined();
  });

  describe('tick draining', () => {
    it('keeps claiming while batches come back full, then stops', async () => {
      const spy = jest
        .spyOn(service, 'processDue')
        .mockResolvedValueOnce(10)
        .mockResolvedValueOnce(10)
        .mockResolvedValueOnce(3);

      await service.tick();

      expect(spy).toHaveBeenCalledTimes(3);
      expect(spy).toHaveBeenCalledWith(10);
    });

    it('does not start an overlapping tick while one is still running', async () => {
      let finish!: () => void;
      const spy = jest
        .spyOn(service, 'processDue')
        .mockImplementation(
          () => new Promise<number>((resolve) => (finish = () => resolve(0))),
        );

      const first = service.tick();
      await service.tick(); // returns immediately
      expect(spy).toHaveBeenCalledTimes(1);

      finish();
      await first;
      spy.mockResolvedValue(0);
      await service.tick();
      expect(spy).toHaveBeenCalledTimes(2);
    });

    it('uploads several jobs at once, bounded by the lane count', async () => {
      claimJobs.mockResolvedValue(
        Array.from({ length: 12 }, (_, i) => ({
          id: `j${i}`,
          historyId: `h${i}`,
          storageKey: `k${i}`,
          contentType: 'text/plain',
          payload: new Uint8Array(1),
          attempts: 1,
        })),
      );
      let inFlight = 0;
      let peak = 0;
      storage.upload.mockImplementation(async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
      });

      await service.processDue(12);

      expect(storage.upload).toHaveBeenCalledTimes(12);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(5);
    });
  });
});
