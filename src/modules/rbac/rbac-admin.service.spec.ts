import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';

import { Prisma } from '@/generated/prisma/client';

import { RbacAdminService } from './rbac-admin.service';

function uniqueViolation() {
  return new Prisma.PrismaClientKnownRequestError('dup', {
    code: 'P2002',
    clientVersion: 'x',
  });
}

describe('RbacAdminService', () => {
  let db: any;
  let rbac: { sync: jest.Mock };
  let invariant: { guarded: jest.Mock };
  let service: RbacAdminService;

  const perm = (actions: string[]) => ({
    id: 'p1',
    name: 'users',
    actions: actions.map((action) => ({ action })),
  });

  beforeEach(() => {
    db = {
      role: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      permission: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      permissionAction: {
        deleteMany: jest.fn(),
        createMany: jest.fn(),
      },
      rolePermission: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
        count: jest.fn(),
      },
      grantAction: { deleteMany: jest.fn(), createMany: jest.fn() },
      userRole: {
        findMany: jest.fn(),
        count: jest.fn(),
        deleteMany: jest.fn(),
        createMany: jest.fn(),
      },
      user: { findUnique: jest.fn() },
      rbacPolicyState: { upsert: jest.fn() },
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(db)),
    };
    rbac = { sync: jest.fn().mockResolvedValue(undefined) };
    invariant = {
      guarded: jest.fn((fn: (tx: unknown) => unknown) => fn(db)),
    };
    service = new RbacAdminService(db, rbac as never, invariant as never);
  });

  const expectPolicyBumped = () => {
    expect(db.rbacPolicyState.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { version: { increment: 1 } } }),
    );
    expect(rbac.sync).toHaveBeenCalled();
  };

  describe('roles', () => {
    it('lists roles with flattened grant actions', async () => {
      db.role.findMany.mockResolvedValue([
        {
          id: 'r',
          permissions: [
            { id: 'g', actions: [{ action: 'b' }, { action: 'a' }] },
          ],
        },
      ]);

      const [role] = await service.listRoles();

      expect(role.permissions[0].actions).toEqual(['a', 'b']);
    });

    it('creates a role and bumps the policy version', async () => {
      db.role.create.mockResolvedValue({ id: 'r1' });
      await service.createRole('actor', { name: 'x' });
      expectPolicyBumped();
    });

    it('maps duplicate names to 409', async () => {
      db.role.create.mockRejectedValue(uniqueViolation());
      await expect(service.createRole('a', { name: 'x' })).rejects.toThrow(
        ConflictException,
      );
      expect(rbac.sync).not.toHaveBeenCalled();
    });

    it('rethrows unrelated errors', async () => {
      db.role.create.mockRejectedValue(new Error('boom'));
      await expect(service.createRole('a', { name: 'x' })).rejects.toThrow(
        'boom',
      );
    });

    it('updates an existing role, 404 when missing', async () => {
      db.role.findUnique.mockResolvedValueOnce(null);
      await expect(service.updateRole('a', 'r', {})).rejects.toThrow(
        NotFoundException,
      );

      db.role.findUnique.mockResolvedValueOnce({ id: 'r' });
      db.role.update.mockResolvedValue({ id: 'r' });
      await service.updateRole('a', 'r', { name: 'n' });
      expectPolicyBumped();
    });

    it('refuses to delete a role that still has grants or assignments', async () => {
      db.role.findUnique.mockResolvedValue({ id: 'r' });
      db.rolePermission.count.mockResolvedValue(1);
      db.userRole.count.mockResolvedValue(0);

      await expect(service.deleteRole('a', 'r')).rejects.toThrow(
        ConflictException,
      );
      expect(db.role.delete).not.toHaveBeenCalled();
    });

    it('deletes an unused role', async () => {
      db.role.findUnique.mockResolvedValue({ id: 'r' });
      db.rolePermission.count.mockResolvedValue(0);
      db.userRole.count.mockResolvedValue(0);

      await service.deleteRole('a', 'r');

      // Deleting a role cascades to grants and assignments, so it must hold
      // the admin lock like every other admin-removing operation.
      expect(invariant.guarded).toHaveBeenCalled();
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(db.role.delete).toHaveBeenCalledWith({ where: { id: 'r' } });
      expectPolicyBumped();
    });
  });

  describe('permissions', () => {
    it('creates a permission with its actions', async () => {
      db.permission.create.mockResolvedValue(perm(['list']));

      const result = await service.createPermission('a', {
        name: 'users',
        actions: ['list'],
      });

      expect(db.permission.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            actions: { create: [{ action: 'list' }] },
          }),
        }),
      );
      expect(result.actions).toEqual(['list']);
      expectPolicyBumped();
    });

    it('lists permissions with flattened actions', async () => {
      db.permission.findMany.mockResolvedValue([perm(['z', 'a'])]);
      const [p] = await service.listPermissions();
      expect(p.actions).toEqual(['a', 'z']);
    });

    it('syncs actions on update inside the admin guard', async () => {
      db.permission.findUnique.mockResolvedValue(perm(['list', 'old']));
      db.permission.update.mockResolvedValue(perm(['list', 'new']));

      await service.updatePermission('a', 'p1', { actions: ['list', 'new'] });

      expect(invariant.guarded).toHaveBeenCalled();
      expect(db.permissionAction.deleteMany).toHaveBeenCalledWith({
        where: { permissionId: 'p1', action: { in: ['old'] } },
      });
      expect(db.permissionAction.createMany).toHaveBeenCalledWith({
        data: [{ permissionId: 'p1', action: 'new' }],
      });
    });

    it('404s when updating or deleting a missing permission', async () => {
      db.permission.findUnique.mockResolvedValue(null);
      await expect(service.updatePermission('a', 'p', {})).rejects.toThrow(
        NotFoundException,
      );
      await expect(service.deletePermission('a', 'p')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('refuses to delete a permission with grants', async () => {
      db.permission.findUnique.mockResolvedValue(perm([]));
      db.rolePermission.count.mockResolvedValue(2);
      await expect(service.deletePermission('a', 'p1')).rejects.toThrow(
        ConflictException,
      );
    });

    it('deletes an ungranted permission', async () => {
      db.permission.findUnique.mockResolvedValue(perm([]));
      db.rolePermission.count.mockResolvedValue(0);
      await service.deletePermission('a', 'p1');
      expect(db.permission.delete).toHaveBeenCalled();
      expectPolicyBumped();
    });
  });

  describe('grants', () => {
    it('lists grants with flattened actions', async () => {
      db.rolePermission.findMany.mockResolvedValue([
        { id: 'g', actions: [{ action: 'x' }] },
      ]);
      expect((await service.listGrants())[0].actions).toEqual(['x']);
    });

    it('creates a grant whose actions belong to the permission', async () => {
      db.role.findUnique.mockResolvedValue({ id: 'r' });
      db.permission.findUnique.mockResolvedValue(perm(['list', 'read']));
      db.rolePermission.create.mockResolvedValue({ id: 'g1' });
      db.rolePermission.findUniqueOrThrow.mockResolvedValue({
        id: 'g1',
        actions: [{ action: 'list' }],
      });

      const grant = await service.createGrant('a', {
        roleId: 'r',
        permissionId: 'p1',
        actions: ['list'],
      });

      expect(db.grantAction.createMany).toHaveBeenCalledWith({
        data: [{ grantId: 'g1', permissionId: 'p1', action: 'list' }],
      });
      expect(grant.actions).toEqual(['list']);
      expect(invariant.guarded).toHaveBeenCalled();
      expectPolicyBumped();
    });

    it("expands 'all: true' to the permission's actions as they are now", async () => {
      db.role.findUnique.mockResolvedValue({ id: 'r' });
      db.permission.findUnique.mockResolvedValue(perm(['list', 'delete_any']));
      db.rolePermission.create.mockResolvedValue({ id: 'g1' });
      db.rolePermission.findUniqueOrThrow.mockResolvedValue({
        id: 'g1',
        actions: [{ action: 'list' }, { action: 'delete_any' }],
      });

      await service.createGrant('a', {
        roleId: 'r',
        permissionId: 'p1',
        all: true,
      });

      expect(db.grantAction.createMany).toHaveBeenCalledWith({
        data: [
          { grantId: 'g1', permissionId: 'p1', action: 'list' },
          { grantId: 'g1', permissionId: 'p1', action: 'delete_any' },
        ],
      });
    });

    it('never writes a grant without actions', async () => {
      db.role.findUnique.mockResolvedValue({ id: 'r' });
      db.permission.findUnique.mockResolvedValue(perm([]));

      await expect(
        service.createGrant('a', {
          roleId: 'r',
          permissionId: 'p1',
          all: true,
        }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.createGrant('a', {
          roleId: 'r',
          permissionId: 'p1',
          actions: [],
        }),
      ).rejects.toThrow(BadRequestException);
      expect(db.rolePermission.create).not.toHaveBeenCalled();
    });

    it("update with 'all: true' rewrites the grant to the current actions", async () => {
      db.rolePermission.findUnique.mockResolvedValue({
        id: 'g1',
        permissionId: 'p1',
      });
      db.permission.findUnique.mockResolvedValue(perm(['a', 'b']));
      db.rolePermission.update.mockResolvedValue({ id: 'g1', actions: [] });

      await service.updateGrant('x', 'g1', { all: true });

      expect(db.grantAction.createMany).toHaveBeenCalledWith({
        data: [
          { grantId: 'g1', permissionId: 'p1', action: 'a' },
          { grantId: 'g1', permissionId: 'p1', action: 'b' },
        ],
      });
    });

    it('rejects actions the permission does not define', async () => {
      db.role.findUnique.mockResolvedValue({ id: 'r' });
      db.permission.findUnique.mockResolvedValue(perm(['list']));

      await expect(
        service.createGrant('a', {
          roleId: 'r',
          permissionId: 'p1',
          actions: ['bogus'],
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('404s for a missing role or permission', async () => {
      db.role.findUnique.mockResolvedValue(null);
      await expect(
        service.createGrant('a', {
          roleId: 'r',
          permissionId: 'p',
          actions: ['list'],
        }),
      ).rejects.toThrow('Role not found');

      db.role.findUnique.mockResolvedValue({ id: 'r' });
      db.permission.findUnique.mockResolvedValue(null);
      await expect(
        service.createGrant('a', {
          roleId: 'r',
          permissionId: 'p',
          actions: ['list'],
        }),
      ).rejects.toThrow('Permission not found');
    });

    it('maps a duplicate grant to 409', async () => {
      db.role.findUnique.mockResolvedValue({ id: 'r' });
      db.permission.findUnique.mockResolvedValue(perm(['list']));
      db.rolePermission.create.mockRejectedValue(uniqueViolation());

      await expect(
        service.createGrant('a', {
          roleId: 'r',
          permissionId: 'p1',
          actions: ['list'],
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('replaces grant actions on update', async () => {
      db.rolePermission.findUnique.mockResolvedValue({
        id: 'g1',
        permissionId: 'p1',
      });
      db.permission.findUnique.mockResolvedValue(perm(['list']));
      db.rolePermission.update.mockResolvedValue({
        id: 'g1',
        actions: [{ action: 'list' }],
      });

      await service.updateGrant('a', 'g1', { actions: ['list'] });

      expect(db.grantAction.deleteMany).toHaveBeenCalledWith({
        where: { grantId: 'g1' },
      });
      expect(db.grantAction.createMany).toHaveBeenCalled();
      expect(invariant.guarded).toHaveBeenCalled();
    });

    it('404s when updating or deleting a missing grant', async () => {
      db.rolePermission.findUnique.mockResolvedValue(null);
      await expect(
        service.updateGrant('a', 'g', { actions: ['list'] }),
      ).rejects.toThrow(NotFoundException);
      await expect(service.deleteGrant('a', 'g')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('deletes a grant inside the admin guard', async () => {
      db.rolePermission.findUnique.mockResolvedValue({ id: 'g' });
      await service.deleteGrant('a', 'g');
      expect(db.rolePermission.delete).toHaveBeenCalledWith({
        where: { id: 'g' },
      });
      expect(invariant.guarded).toHaveBeenCalled();
      expectPolicyBumped();
    });
  });

  describe('user roles', () => {
    it('lists the roles of an existing user', async () => {
      db.user.findUnique.mockResolvedValue({ id: 'u', status: 'ACTIVE' });
      db.userRole.findMany.mockResolvedValue([{ role: { id: 'r' } }]);
      expect(await service.listUserRoles('u')).toEqual([{ id: 'r' }]);
    });

    it('404s for an unknown user', async () => {
      db.user.findUnique.mockResolvedValue(null);
      await expect(service.listUserRoles('u')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('replaces the role set inside the admin guard', async () => {
      db.user.findUnique.mockResolvedValue({ id: 'u', status: 'ACTIVE' });
      db.role.findMany.mockResolvedValue([{ id: 'r1' }]);
      db.userRole.findMany.mockResolvedValue([{ roleId: 'old' }]);

      await service.setUserRoles('actor', 'u', ['r1']);

      expect(invariant.guarded).toHaveBeenCalled();
      expect(db.userRole.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'u', roleId: { notIn: ['r1'] } },
      });
      expect(db.userRole.createMany).toHaveBeenCalledWith({
        data: [{ userId: 'u', roleId: 'r1' }],
        skipDuplicates: true,
      });
    });

    it('404s when a role id does not exist', async () => {
      db.user.findUnique.mockResolvedValue({ id: 'u', status: 'ACTIVE' });
      db.role.findMany.mockResolvedValue([]);
      await expect(service.setUserRoles('a', 'u', ['nope'])).rejects.toThrow(
        'Role not found: nope',
      );
    });

    it('refuses to assign roles to a deleted user', async () => {
      db.user.findUnique.mockResolvedValue({ id: 'u', status: 'DELETED' });
      await expect(service.setUserRoles('a', 'u', [])).rejects.toThrow(
        ConflictException,
      );
    });

    it('removes a single role, 404 when the user lacks it', async () => {
      db.user.findUnique.mockResolvedValue({ id: 'u', status: 'ACTIVE' });
      db.userRole.deleteMany.mockResolvedValueOnce({ count: 1 });
      await service.removeUserRole('a', 'u', 'r');
      expect(invariant.guarded).toHaveBeenCalled();

      db.userRole.deleteMany.mockResolvedValueOnce({ count: 0 });
      await expect(service.removeUserRole('a', 'u', 'r')).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});
