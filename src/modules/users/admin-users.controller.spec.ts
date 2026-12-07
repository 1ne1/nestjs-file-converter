import { PERMISSION_KEY } from '@/modules/rbac/require-permission.decorator';

import { AdminUsersController } from './admin-users.controller';

describe('AdminUsersController', () => {
  it('lists users via the service and requires users@list', async () => {
    const users = { list: jest.fn().mockResolvedValue({ items: [] }) };
    const controller = new AdminUsersController(users as never);

    const query = { limit: 20, sort: 'createdAt', order: 'desc' } as never;
    expect(await controller.list(query)).toEqual({ items: [] });
    expect(users.list).toHaveBeenCalledWith(query);
    expect(
      Reflect.getMetadata(
        PERMISSION_KEY,
        Object.getOwnPropertyDescriptor(AdminUsersController.prototype, 'list')
          ?.value as object,
      ),
    ).toBe('users@list');
  });
});
