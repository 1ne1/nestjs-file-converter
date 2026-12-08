import { ConflictException, Injectable } from '@nestjs/common';

import { PrismaService } from '@/core/database/prisma.service';
import { Prisma, UserStatus } from '@/generated/prisma/client';

import { splitPermission, PERMISSIONS } from './permission-catalog';

// Arbitrary constant: serialises every operation that can remove an admin
// (and the seed, which can add one).
export const ADMIN_LOCK_KEY = 7_201_101;

/**
 * The advisory lock is taken inside the transaction, so waiting for it counts
 * against Prisma's default 5s transaction timeout; a burst of bulk deletions
 * would otherwise fail with P2028 (a 500) just for queueing.
 */
export const ADMIN_TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const;

const { resource: MANAGE_RESOURCE, action: MANAGE_ACTION } = splitPermission(
  PERMISSIONS.RBAC_MANAGE,
);

/** Active users holding a role whose grant covers `rbac@manage`. */
const MANAGER_WHERE: Prisma.UserWhereInput = {
  status: UserStatus.ACTIVE,
  roles: {
    some: {
      role: {
        permissions: {
          some: {
            permission: {
              name: MANAGE_RESOURCE,
              actions: { some: { action: MANAGE_ACTION } },
            },
            actions: { some: { action: MANAGE_ACTION } },
          },
        },
      },
    },
  },
};

/**
 * Enforces "the last active administrator cannot be removed": any operation
 * that may reduce the number of active `rbac@manage` holders must run through
 * `guarded`, which serialises such operations and rolls back (409) if the
 * operation would take the count from >0 to 0.
 */
@Injectable()
export class AdminInvariantService {
  constructor(private readonly prisma: PrismaService) {}

  countManagers(tx: Prisma.TransactionClient): Promise<number> {
    return tx.user.count({ where: MANAGER_WHERE });
  }

  async guarded<T>(
    operation: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ADMIN_LOCK_KEY})`;
      const before = await this.countManagers(tx);

      const result = await operation(tx);

      if (before > 0 && (await this.countManagers(tx)) === 0) {
        throw new ConflictException({
          statusCode: 409,
          code: 'last_admin',
          message: 'Cannot remove the last active administrator',
        });
      }
      return result;
    }, ADMIN_TX_OPTIONS);
  }
}
