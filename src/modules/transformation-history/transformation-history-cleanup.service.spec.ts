import { PrismaService } from '@/core/database/prisma.service';
import { StorageService } from '@/core/storage/storage.service';

import { TransformationHistoryCleanupService } from './transformation-history-cleanup.service';

describe('TransformationHistoryCleanupService', () => {
  let tx: {
    $queryRaw: jest.Mock;
    transformationHistory: { deleteMany: jest.Mock };
  };
  let prisma: { $transaction: jest.Mock };
  let storage: { delete: jest.Mock };
  let service: TransformationHistoryCleanupService;

  beforeEach(() => {
    tx = {
      $queryRaw: jest.fn(),
      transformationHistory: {
        deleteMany: jest.fn().mockResolvedValue(undefined),
      },
    };
    prisma = {
      $transaction: jest.fn((fn: (client: typeof tx) => unknown) => fn(tx)),
    };
    storage = { delete: jest.fn().mockResolvedValue(undefined) };

    service = new TransformationHistoryCleanupService(
      prisma as unknown as PrismaService,
      storage as unknown as StorageService,
    );

    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('does nothing when there are no expired records', async () => {
    tx.$queryRaw.mockResolvedValue([]);

    await service.purgeExpired();

    expect(storage.delete).not.toHaveBeenCalled();
    expect(tx.transformationHistory.deleteMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('deletes objects first, then the rows', async () => {
    tx.$queryRaw.mockResolvedValue([
      { id: 'a', fileId: 'key-a' },
      { id: 'b', fileId: null },
      { id: 'c', fileId: 'key-c' },
    ]);

    await service.purgeExpired();

    expect(storage.delete).toHaveBeenCalledTimes(2);
    expect(tx.transformationHistory.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['a', 'b', 'c'] } },
    });
  });

  it('keeps rows whose storage delete failed so they are retried', async () => {
    storage.delete.mockImplementation((key: string) =>
      key === 'key-a'
        ? Promise.reject(new Error('s3 failure'))
        : Promise.resolve(undefined),
    );
    tx.$queryRaw.mockResolvedValue([
      { id: 'a', fileId: 'key-a' },
      { id: 'b', fileId: 'key-b' },
    ]);

    await service.purgeExpired();

    expect(storage.delete).toHaveBeenCalledWith('key-b');
    expect(tx.transformationHistory.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['b'] } },
    });
  });

  it('processes full batches repeatedly until a short one', async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({
      id: `id-${i}`,
      fileId: null,
    }));
    tx.$queryRaw
      .mockResolvedValueOnce(full)
      .mockResolvedValueOnce([{ id: 'last', fileId: null }]);

    await service.purgeExpired();

    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
  });

  it('stops early when nothing in a full batch could be removed', async () => {
    storage.delete.mockRejectedValue(new Error('s3 down'));
    tx.$queryRaw.mockResolvedValue(
      Array.from({ length: 100 }, (_, i) => ({ id: `id-${i}`, fileId: 'k' })),
    );

    await service.purgeExpired();

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.transformationHistory.deleteMany).not.toHaveBeenCalled();
  });

  it('never throws out of the cron handler', async () => {
    prisma.$transaction.mockRejectedValue(new Error('db down'));

    await expect(service.purgeExpired()).resolves.toBeUndefined();
  });
});
