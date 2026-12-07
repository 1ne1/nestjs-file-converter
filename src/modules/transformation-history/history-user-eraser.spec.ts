import { UserErasureRegistry } from '@/modules/users/deletion/user-eraser';

import { HistoryUserEraser } from './history-user-eraser';

describe('HistoryUserEraser', () => {
  let prisma: any;
  let storage: { delete: jest.Mock };
  let eraser: HistoryUserEraser;

  beforeEach(() => {
    prisma = {
      transformationHistory: { findMany: jest.fn(), deleteMany: jest.fn() },
    };
    storage = { delete: jest.fn().mockResolvedValue(undefined) };
    eraser = new HistoryUserEraser(
      new UserErasureRegistry(),
      prisma,
      storage as never,
    );
  });

  it('registers itself with the erasure registry', () => {
    const registry = new UserErasureRegistry();
    new HistoryUserEraser(registry, prisma, storage as never).onModuleInit();
    expect(registry.list()[0].name).toBe('transformation-history');
  });

  it('deletes stored objects before rows, batch by batch', async () => {
    prisma.transformationHistory.findMany
      .mockResolvedValueOnce([
        { id: 'a', fileId: 'f-a' },
        { id: 'b', fileId: null },
      ])
      .mockResolvedValueOnce([]);

    await eraser.erase('u1');

    expect(storage.delete).toHaveBeenCalledTimes(1);
    expect(storage.delete).toHaveBeenCalledWith('f-a');
    expect(prisma.transformationHistory.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['a', 'b'] } },
    });
  });

  it('keeps rows when an object cannot be deleted so a retry can find them', async () => {
    prisma.transformationHistory.findMany.mockResolvedValue([
      { id: 'a', fileId: 'f-a' },
    ]);
    storage.delete.mockRejectedValue(new Error('s3 down'));

    await expect(eraser.erase('u1')).rejects.toThrow('s3 down');
    expect(prisma.transformationHistory.deleteMany).not.toHaveBeenCalled();
  });
});
