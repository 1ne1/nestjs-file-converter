import { RbacAdminController } from './rbac-admin.controller';
import { PERMISSION_KEY } from './require-permission.decorator';

describe('RbacAdminController', () => {
  let admin: Record<string, jest.Mock>;
  let controller: RbacAdminController;
  const req = { user: { id: 'actor-1', email: 'a@x.com' } } as never;

  beforeEach(() => {
    admin = {
      listRoles: jest.fn().mockResolvedValue(['roles']),
      createRole: jest.fn().mockResolvedValue('role'),
      updateRole: jest.fn().mockResolvedValue('role'),
      deleteRole: jest.fn().mockResolvedValue(undefined),
      listPermissions: jest.fn().mockResolvedValue(['perms']),
      createPermission: jest.fn().mockResolvedValue('perm'),
      updatePermission: jest.fn().mockResolvedValue('perm'),
      deletePermission: jest.fn().mockResolvedValue(undefined),
      listGrants: jest.fn().mockResolvedValue(['grants']),
      createGrant: jest.fn().mockResolvedValue('grant'),
      updateGrant: jest.fn().mockResolvedValue('grant'),
      deleteGrant: jest.fn().mockResolvedValue(undefined),
      listUserRoles: jest.fn().mockResolvedValue(['r']),
      setUserRoles: jest.fn().mockResolvedValue(['r']),
      removeUserRole: jest.fn().mockResolvedValue(undefined),
    };
    controller = new RbacAdminController(admin as never);
  });

  it('is protected by rbac@manage at class level', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, RbacAdminController)).toBe(
      'rbac@manage',
    );
  });

  it('delegates list endpoints', async () => {
    expect(await controller.listRoles()).toEqual(['roles']);
    expect(await controller.listPermissions()).toEqual(['perms']);
    expect(await controller.listGrants()).toEqual(['grants']);
  });

  it('passes the acting user to mutations', async () => {
    await controller.createRole(req, { name: 'r' } as never);
    await controller.updateRole(req, 'id', { name: 'r2' } as never);
    await controller.deleteRole(req, 'id');
    await controller.createPermission(req, { name: 'p' } as never);
    await controller.updatePermission(req, 'id', {} as never);
    await controller.deletePermission(req, 'id');
    await controller.createGrant(req, {} as never);
    await controller.updateGrant(req, 'id', {} as never);
    await controller.deleteGrant(req, 'id');

    expect(admin.createRole).toHaveBeenCalledWith('actor-1', { name: 'r' });
    expect(admin.deleteRole).toHaveBeenCalledWith('actor-1', 'id');
    expect(admin.updatePermission).toHaveBeenCalledWith('actor-1', 'id', {});
    expect(admin.deleteGrant).toHaveBeenCalledWith('actor-1', 'id');
  });

  it('manages user role assignments', async () => {
    await controller.listUserRoles('u1');
    await controller.setUserRoles(req, 'u1', { roleIds: ['r1'] });
    await controller.removeUserRole(req, 'u1', 'r1');

    expect(admin.listUserRoles).toHaveBeenCalledWith('u1');
    expect(admin.setUserRoles).toHaveBeenCalledWith('actor-1', 'u1', ['r1']);
    expect(admin.removeUserRole).toHaveBeenCalledWith('actor-1', 'u1', 'r1');
  });
});
