import { ServiceUnavailableException } from '@nestjs/common';

import { RbacService } from './rbac.service';

describe('RbacService', () => {
  let prisma: any;
  let config: any;
  let service: RbacService;

  const configValues: Record<string, number> = {
    RBAC_POLICY_POLL_SECONDS: 5,
    RBAC_POLICY_MAX_STALE_SECONDS: 60,
  };

  const policy = {
    version: BigInt(3),
    roles: [
      {
        name: 'admin',
        permissions: [
          {
            permission: { name: 'users' },
            actions: [{ action: 'list' }, { action: 'delete_any' }],
          },
          { permission: { name: 'rbac' }, actions: [{ action: 'manage' }] },
        ],
      },
      {
        name: 'empty',
        permissions: [{ permission: { name: 'users' }, actions: [] }],
      },
      {
        name: 'reader',
        permissions: [
          { permission: { name: 'users' }, actions: [{ action: 'list' }] },
        ],
      },
    ],
    permissions: [
      {
        name: 'users',
        actions: [{ action: 'list' }, { action: 'delete_any' }],
      },
      { name: 'rbac', actions: [{ action: 'manage' }] },
    ],
  };

  function givenPolicy(version = policy.version) {
    prisma.rbacPolicyState.findUnique.mockResolvedValue({ version });
    prisma.role.findMany.mockResolvedValue(policy.roles);
    prisma.permission.findMany.mockResolvedValue(policy.permissions);
  }

  function givenUserRoles(...names: string[]) {
    prisma.userRole.findMany.mockResolvedValue(
      names.map((name) => ({ role: { name } })),
    );
  }

  beforeEach(() => {
    prisma = {
      rbacPolicyState: { findUnique: jest.fn() },
      role: { findMany: jest.fn() },
      permission: { findMany: jest.fn() },
      userRole: { findMany: jest.fn() },
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(prisma)),
    };
    config = { get: jest.fn((key: string) => configValues[key]) };
    service = new RbacService(prisma, config);
    givenPolicy();
  });

  afterEach(() => {
    service.onModuleDestroy();
    jest.useRealTimers();
  });

  describe('snapshot loading', () => {
    it('loads the policy version and data in one repeatable-read transaction', async () => {
      await service.reload();

      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: 'RepeatableRead',
      });
      expect(service.policyVersion).toBe(BigInt(3));
    });

    it('fails closed with 503 before any snapshot has loaded', async () => {
      await expect(service.hasPermission('u', 'users@list')).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('keeps the previous snapshot when a reload fails', async () => {
      await service.reload();
      prisma.$transaction.mockRejectedValueOnce(new Error('db down'));

      await expect(service.reload()).rejects.toThrow('db down');

      givenUserRoles('admin');
      await expect(service.hasPermission('u', 'users@list')).resolves.toBe(
        true,
      );
    });

    it('onModuleInit survives an initial load failure and stays closed', async () => {
      prisma.$transaction.mockRejectedValueOnce(new Error('db down'));

      await service.onModuleInit();

      await expect(service.hasPermission('u', 'users@list')).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('onModuleInit loads the snapshot and starts polling', async () => {
      jest.useFakeTimers();
      await service.onModuleInit();
      expect(service.policyVersion).toBe(BigInt(3));

      givenPolicy(BigInt(4));
      await jest.advanceTimersByTimeAsync(5000);

      expect(service.policyVersion).toBe(BigInt(4));
    });
  });

  describe('serialised reloads', () => {
    const deferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => (resolve = r));
      return { promise, resolve };
    };

    it('never runs two loads at once, and runs them in call order', async () => {
      const gates = [deferred<void>(), deferred<void>()];
      const order: string[] = [];
      let running = 0;
      let overlapped = false;
      let call = 0;
      prisma.$transaction.mockImplementation(async () => {
        const n = call++;
        order.push(`start${n}`);
        if (++running > 1) overlapped = true;
        await gates[n].promise;
        running--;
        order.push(`end${n}`);
        return {
          version: BigInt(10 + n),
          roles: policy.roles,
          permissions: policy.permissions,
        };
      });

      const first = service.reload();
      const second = service.reload();
      await new Promise((r) => setImmediate(r));
      expect(order).toEqual(['start0']);

      // The newer load is released first; the older must still not win.
      gates[1].resolve();
      gates[0].resolve();
      await Promise.all([first, second]);

      expect(overlapped).toBe(false);
      expect(order).toEqual(['start0', 'end0', 'start1', 'end1']);
      expect(service.policyVersion).toBe(BigInt(11));
    });

    it('does not swap in a snapshot older than the loaded one', async () => {
      givenPolicy(BigInt(7));
      await service.reload();

      givenPolicy(BigInt(5));
      await service.reload();

      expect(service.policyVersion).toBe(BigInt(7));
    });

    it('a sync queued behind a reload sees the version that reload wrote', async () => {
      const gate = deferred<void>();
      prisma.$transaction.mockImplementationOnce(async () => {
        await gate.promise;
        return {
          version: BigInt(8),
          roles: policy.roles,
          permissions: policy.permissions,
        };
      });
      const reloading = service.reload();
      const syncing = service.sync();
      prisma.rbacPolicyState.findUnique.mockResolvedValue({
        version: BigInt(8),
      });
      prisma.$transaction.mockClear();

      gate.resolve();
      await Promise.all([reloading, syncing]);

      // Only the reload loaded; sync found that version current.
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(service.policyVersion).toBe(BigInt(8));
    });
  });

  describe('sync', () => {
    it('reloads only when the persisted version changed', async () => {
      await service.reload();
      prisma.$transaction.mockClear();

      await service.sync();
      expect(prisma.$transaction).not.toHaveBeenCalled();

      givenPolicy(BigInt(9));
      await service.sync();
      expect(service.policyVersion).toBe(BigInt(9));
    });

    it('swallows errors so the poller keeps running', async () => {
      prisma.rbacPolicyState.findUnique.mockRejectedValue(new Error('x'));
      await expect(service.sync()).resolves.toBeUndefined();
    });

    it('turns checks into 503 when verification is stale for too long', async () => {
      jest.useFakeTimers();
      await service.reload();
      givenUserRoles('admin');
      await expect(service.hasPermission('u', 'users@list')).resolves.toBe(
        true,
      );

      jest.setSystemTime(Date.now() + 61_000);

      await expect(service.hasPermission('u', 'users@list')).rejects.toThrow(
        ServiceUnavailableException,
      );
    });
  });

  describe('hasPermission', () => {
    beforeEach(async () => {
      await service.reload();
    });

    it('allows every action an explicit grant lists', async () => {
      givenUserRoles('admin');
      expect(await service.hasPermission('u', 'users@delete_any')).toBe(true);
      expect(await service.hasPermission('u', 'users@list')).toBe(true);
    });

    it('allows nothing when a grant lists no actions', async () => {
      givenUserRoles('empty');
      expect(await service.hasPermission('u', 'users@list')).toBe(false);
      expect(await service.hasPermission('u', 'users@delete_any')).toBe(false);
    });

    it('does not extend a grant to an action added to the permission later', async () => {
      givenUserRoles('reader');
      await service.reload();
      prisma.permission.findMany.mockResolvedValue([
        {
          name: 'users',
          actions: [
            { action: 'list' },
            { action: 'delete_any' },
            { action: 'export' },
          ],
        },
        policy.permissions[1],
      ]);
      await service.reload();

      expect(await service.hasPermission('u', 'users@export')).toBe(false);
    });

    it('allows only the listed actions of a restricted grant', async () => {
      givenUserRoles('reader');
      expect(await service.hasPermission('u', 'users@list')).toBe(true);
      expect(await service.hasPermission('u', 'users@delete_any')).toBe(false);
    });

    it('denies actions that do not exist for the resource', async () => {
      givenUserRoles('admin');
      expect(await service.hasPermission('u', 'users@nonsense')).toBe(false);
      expect(await service.hasPermission('u', 'ghost@list')).toBe(false);
    });

    it('grants when any one of the roles matches', async () => {
      givenUserRoles('reader', 'admin');
      expect(await service.hasPermission('u', 'users@delete_any')).toBe(true);
    });

    it('denies users with no roles or unknown roles', async () => {
      givenUserRoles();
      expect(await service.hasPermission('u', 'users@list')).toBe(false);
      givenUserRoles('ghost-role');
      expect(await service.hasPermission('u', 'users@list')).toBe(false);
    });

    it('requires an explicit action', async () => {
      await expect(service.hasPermission('u', 'users')).rejects.toThrow(
        'expected resource@action',
      );
    });
  });

  it('getRoleNamesForUser maps assignments to role names', async () => {
    givenUserRoles('a', 'b');
    expect(await service.getRoleNamesForUser('u')).toEqual(['a', 'b']);
  });
});
