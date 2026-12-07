import { ConflictException } from '@nestjs/common';

import { AdminInvariantService } from './admin-invariant.service';

describe('AdminInvariantService', () => {
  let tx: any;
  let prisma: any;
  let service: AdminInvariantService;

  beforeEach(() => {
    tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      user: { count: jest.fn() },
    };
    prisma = { $transaction: jest.fn((fn: any) => fn(tx)) };
    service = new AdminInvariantService(prisma);
  });

  it('takes the advisory lock and returns the operation result', async () => {
    tx.user.count.mockResolvedValue(2);

    const result = await service.guarded(() => Promise.resolve('ok'));

    expect(result).toBe('ok');
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('rejects an operation that removes the last active administrator', async () => {
    tx.user.count.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

    await expect(service.guarded(() => Promise.resolve())).rejects.toThrow(
      ConflictException,
    );
  });

  it('allows operations while at least one administrator remains', async () => {
    tx.user.count.mockResolvedValueOnce(2).mockResolvedValueOnce(1);

    await expect(service.guarded(() => Promise.resolve())).resolves.toBe(
      undefined,
    );
  });

  it('does not block operations on a system that has no administrator yet', async () => {
    tx.user.count.mockResolvedValue(0);

    await expect(service.guarded(() => Promise.resolve())).resolves.toBe(
      undefined,
    );
  });

  it('counts only active holders of rbac@manage', async () => {
    tx.user.count.mockResolvedValue(1);

    await service.countManagers(tx);

    const where = tx.user.count.mock.calls[0][0].where;
    expect(where.status).toBe('ACTIVE');
    expect(JSON.stringify(where)).toContain('"manage"');
  });
});
