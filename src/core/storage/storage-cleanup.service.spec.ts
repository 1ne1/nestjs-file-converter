import { JOB_MAX_ATTEMPTS } from '@/core/jobs/claim-jobs';
import { JobStatus } from '@/generated/prisma/client';

import { StorageCleanupService } from './storage-cleanup.service';

describe('StorageCleanupService', () => {
  let prisma: any;
  let storage: { delete: jest.Mock };
  let service: StorageCleanupService;

  beforeEach(() => {
    prisma = {
      $queryRawUnsafe: jest.fn(),
      storageCleanupJob: {
        createMany: jest.fn(),
        delete: jest.fn(),
        update: jest.fn(),
      },
    };
    storage = { delete: jest.fn().mockResolvedValue(undefined) };
    service = new StorageCleanupService(prisma, storage as never);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('enqueues keys, optionally inside a caller transaction', async () => {
    await service.enqueue(['a', 'b']);
    expect(prisma.storageCleanupJob.createMany).toHaveBeenCalledWith({
      data: [{ storageKey: 'a' }, { storageKey: 'b' }],
    });

    const tx = { storageCleanupJob: { createMany: jest.fn() } };
    await service.enqueue(['c'], tx as never);
    expect(tx.storageCleanupJob.createMany).toHaveBeenCalled();

    await service.enqueue([]);
    expect(prisma.storageCleanupJob.createMany).toHaveBeenCalledTimes(1);
  });

  it('deletes the object and removes the job on success', async () => {
    prisma.$queryRawUnsafe
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'j1', storageKey: 'k1', attempts: 1 }]);

    expect(await service.processDue()).toBe(1);

    expect(storage.delete).toHaveBeenCalledWith('k1');
    expect(prisma.storageCleanupJob.delete).toHaveBeenCalledWith({
      where: { id: 'j1' },
    });
  });

  it('retries with backoff and finally marks the job FAILED', async () => {
    storage.delete.mockRejectedValue(new Error('s3 down'));

    prisma.$queryRawUnsafe
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'j1', storageKey: 'k1', attempts: 1 }]);
    await service.processDue();
    expect(prisma.storageCleanupJob.update.mock.calls[0][0].data.status).toBe(
      JobStatus.PENDING,
    );

    prisma.$queryRawUnsafe
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: 'j1', storageKey: 'k1', attempts: JOB_MAX_ATTEMPTS },
      ]);
    await service.processDue();
    expect(prisma.storageCleanupJob.update.mock.calls[1][0].data.status).toBe(
      JobStatus.FAILED,
    );
  });

  it('tick swallows errors', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    prisma.$queryRawUnsafe.mockRejectedValue(new Error('db'));
    await expect(service.tick()).resolves.toBeUndefined();
  });

  describe('tick draining', () => {
    it('keeps claiming while batches come back full, then stops', async () => {
      const spy = jest
        .spyOn(service, 'processDue')
        .mockResolvedValueOnce(50)
        .mockResolvedValueOnce(50)
        .mockResolvedValueOnce(7);

      await service.tick();

      expect(spy).toHaveBeenCalledTimes(3);
      expect(spy).toHaveBeenCalledWith(50);
    });

    it('does not start an overlapping tick while one is still running', async () => {
      let finish!: () => void;
      const spy = jest
        .spyOn(service, 'processDue')
        .mockImplementation(
          () => new Promise<number>((resolve) => (finish = () => resolve(0))),
        );

      const first = service.tick();
      await service.tick();
      expect(spy).toHaveBeenCalledTimes(1);

      finish();
      await first;
    });

    it('deletes several objects at once, bounded by the lane count', async () => {
      prisma.$queryRawUnsafe.mockResolvedValueOnce([]).mockResolvedValueOnce(
        Array.from({ length: 25 }, (_, i) => ({
          id: `j${i}`,
          storageKey: `k${i}`,
          attempts: 1,
        })),
      );
      let inFlight = 0;
      let peak = 0;
      storage.delete.mockImplementation(async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
      });

      await service.processDue(25);

      expect(storage.delete).toHaveBeenCalledTimes(25);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(10);
    });
  });
});
