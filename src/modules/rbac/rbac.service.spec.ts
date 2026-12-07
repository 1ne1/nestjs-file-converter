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
          { permission: { name: 'users' }, actions: [] },
          { permission: { name: 'rbac' }, actions: [{ action: 'manage' }] },
        ],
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

    it('allows any existing action when the grant lists none', async () => {
      givenUserRoles('admin');
      expect(await service.hasPermission('u', 'users@delete_any')).toBe(true);
      expect(await service.hasPermission('u', 'users@list')).toBe(true);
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
