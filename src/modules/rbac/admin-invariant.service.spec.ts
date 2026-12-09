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

  it('takes the lock before counting, counts around the operation, in that order', async () => {
    const order: string[] = [];
    tx.$executeRaw.mockImplementation(() => {
      order.push('lock');
      return Promise.resolve(1);
    });
    tx.user.count.mockImplementation(() => {
      order.push('count');
      return Promise.resolve(2);
    });

    await service.guarded(() => {
      order.push('op');
      return Promise.resolve();
    });

    expect(order).toEqual(['lock', 'count', 'op', 'count']);
  });

  it('rolls back (propagates) when the operation itself throws, without recounting', async () => {
    tx.user.count.mockResolvedValue(2);

    await expect(
      service.guarded(() => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom');
    expect(tx.user.count).toHaveBeenCalledTimes(1);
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
    // Both the permission and the grant must carry the action: a grant
    // with no matching action row grants nothing and is not an administrator.
    const permissions = where.roles.some.role.permissions.some;
    expect(permissions.permission.actions.some.action).toBe('manage');
    expect(permissions.actions.some.action).toBe('manage');
    expect(permissions.permission.name).toBe('rbac');
  });
});
