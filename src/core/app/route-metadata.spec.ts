import { GUARDS_METADATA, METHOD_METADATA } from '@nestjs/common/constants';

import { AuthController } from '@/modules/auth/auth.controller';
import { JwtAuthGuard } from '@/core/auth/jwt-auth.guard';
import { HealthController } from '@/core/health/health.controller';
import { ImageTransformationController } from '@/modules/image-transformation/image-transformation.controller';
import { PermissionGuard } from '@/modules/rbac/permission.guard';
import { PERMISSION_KEY } from '@/modules/rbac/require-permission.decorator';
import { RbacAdminController } from '@/modules/rbac/rbac-admin.controller';
import { TransformationController } from '@/modules/transformation/transformation.controller';
import {
  TransformationHistoryAdminController,
  TransformationHistoryController,
} from '@/modules/transformation-history/transformation-history.controller';
import { AdminUsersController } from '@/modules/users/admin-users.controller';
import { UsersController } from '@/modules/users/users.controller';

/**
 * Controller specs instantiate controllers directly, so decorators never run
 * there. This reads the decorator metadata itself: dropping a guard, a
 * @RequirePermission or a @Throttle from any route fails here, and a new
 * route fails until it is classified below.
 */
type Ctor = new (...args: never[]) => object;

const THROTTLE_LIMIT = 'THROTTLER:LIMITdefault';

const guardsOf = (target: object): unknown[] =>
  (Reflect.getMetadata(GUARDS_METADATA, target) as unknown[] | undefined) ?? [];

function routes(controller: Ctor) {
  return Object.getOwnPropertyNames(controller.prototype)
    .filter(
      (name) =>
        Reflect.getMetadata(
          METHOD_METADATA,
          (controller.prototype as Record<string, object>)[name],
        ) !== undefined,
    )
    .map((name) => {
      const handler = (controller.prototype as Record<string, object>)[name];
      const guards = [...guardsOf(controller), ...guardsOf(handler)];
      return {
        key: `${controller.name}.${name}`,
        jwt: guards.includes(JwtAuthGuard),
        permissionGuard: guards.includes(PermissionGuard),
        permission:
          (Reflect.getMetadata(PERMISSION_KEY, handler) as
            | string
            | undefined) ??
          (Reflect.getMetadata(PERMISSION_KEY, controller) as
            | string
            | undefined),
        throttled: Reflect.getMetadata(THROTTLE_LIMIT, handler) !== undefined,
      };
    });
}

const ALL: Ctor[] = [
  HealthController,
  AuthController,
  UsersController,
  AdminUsersController,
  RbacAdminController,
  TransformationController,
  ImageTransformationController,
  TransformationHistoryController,
  TransformationHistoryAdminController,
];
const table = ALL.flatMap(routes);
const byKey = new Map(table.map((r) => [r.key, r]));

// Intentionally reachable without a session (login flow, health, link pages
// that only render an inert page or are capability URLs).
const PUBLIC = new Set([
  'HealthController.check',
  'AuthController.register',
  'AuthController.confirmRegistrationOtp',
  'AuthController.confirmRegistrationPage',
  'AuthController.login',
  'AuthController.confirmLoginOtp',
  'AuthController.confirmLoginPage',
  'AuthController.refresh',
  'AuthController.logout',
]);

describe('route decorator metadata', () => {
  it('finds the routes (guards against the reflection silently matching nothing)', () => {
    expect(table.length).toBeGreaterThanOrEqual(40);
    expect(byKey.has('RbacAdminController.createRole')).toBe(true);
  });

  it('every non-public route is behind JwtAuthGuard, except named page routes', () => {
    const unguarded = table
      .filter((r) => !r.jwt && !PUBLIC.has(r.key))
      .map((r) => r.key);
    // Confirmation landing pages and the capability-URL status route.
    expect(unguarded.sort()).toEqual(
      [
        'UsersController.emailChangePage',
        'UsersController.deletePage',
        'UsersController.deletionStatusByJob',
      ].sort(),
    );
  });

  it('a route with @RequirePermission also has PermissionGuard (the decorator alone does nothing)', () => {
    const broken = table
      .filter((r) => r.permission && !r.permissionGuard)
      .map((r) => r.key);
    expect(broken).toEqual([]);
  });

  it.each([
    ['RbacAdminController.createRole', 'rbac@manage'],
    ['RbacAdminController.deleteGrant', 'rbac@manage'],
    ['AdminUsersController.list', 'users@list'],
    ['TransformationController.convert', 'transformations@convert'],
    ['ImageTransformationController.convert', 'transformations@convert'],
    ['TransformationHistoryController.list', 'transformations@history'],
    ['TransformationHistoryController.download', 'transformations@download'],
  ])('%s requires %s', (key, permission) => {
    const route = byKey.get(key);
    expect(route).toBeDefined();
    expect(route?.permission).toBe(permission);
    expect(route?.permissionGuard).toBe(true);
  });

  it('admin-wide history routes require the *_any permissions', () => {
    const admin = table.filter((r) =>
      r.key.startsWith('TransformationHistoryAdminController.'),
    );
    expect(admin.length).toBe(2);
    for (const r of admin) expect(r.permission).toMatch(/_any$/);
  });

  it('every RBAC admin route requires rbac@manage', () => {
    const rbac = table.filter((r) => r.key.startsWith('RbacAdminController.'));
    expect(rbac.length).toBeGreaterThanOrEqual(14);
    for (const r of rbac) expect(r.permission).toBe('rbac@manage');
  });

  it('credential and listing routes carry the sensitive throttle', () => {
    const auth = table.filter(
      (r) =>
        r.key.startsWith('AuthController.') &&
        // me/refresh/logout use the global limit only.
        !['me', 'refresh', 'logout'].some((n) => r.key.endsWith(`.${n}`)),
    );
    expect(auth.filter((r) => !r.throttled).map((r) => r.key)).toEqual([]);
    for (const key of [
      'AdminUsersController.list',
      'TransformationHistoryController.list',
      'TransformationHistoryAdminController.list',
    ]) {
      expect(byKey.get(key)?.throttled).toBe(true);
    }
  });
});
