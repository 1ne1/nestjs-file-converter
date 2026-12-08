import * as argon2 from 'argon2';

import { Prisma, PrismaClient, UserStatus } from '@/generated/prisma/client';

import { ADMIN_LOCK_KEY, ADMIN_TX_OPTIONS } from './admin-invariant.service';
import {
  ADMIN_ROLE,
  DEFAULT_ROLE_GRANTS,
  DEFAULT_USER_ROLE,
  catalogByResource,
  splitPermission,
} from './permission-catalog';

export interface SeedOptions {
  bootstrapAdminEmail?: string;
  bootstrapAdminPassword?: string;
}

export interface SeedSummary {
  policyChanged: boolean;
  backfilledUsers: number;
  /** 'refused': the account exists but is not ACTIVE, so it was not promoted. */
  bootstrapAdmin: 'created' | 'promoted' | 'unchanged' | 'skipped' | 'refused';
}

type Db = Pick<
  PrismaClient,
  | 'permission'
  | 'permissionAction'
  | 'role'
  | 'rolePermission'
  | 'grantAction'
  | 'rbacPolicyState'
  | 'user'
  | 'userRole'
>;

export interface LegacyPermission {
  name: string;
  roles: string[];
}

/** Thrown when permissions that predate the `resource@action` catalog remain. */
export class UnmappedLegacyPermissionsError extends Error {
  constructor(readonly legacy: LegacyPermission[]) {
    super(
      `Refusing to seed: ${legacy.length} legacy permission(s) are not mapped to the catalog and are inert: ` +
        legacy
          .map(
            (p) =>
              `${p.name}${p.roles.length ? ` (granted to: ${p.roles.join(', ')})` : ''}`,
          )
          .join('; ') +
        '. Map them to a catalog resource@action grant or delete them, then re-run the seed.',
    );
    this.name = 'UnmappedLegacyPermissionsError';
  }
}

const RESOURCE_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Permission names must be catalog-style resource identifiers. Anything else
 * (e.g. `users.read`, `rbac.demo`) is a legacy name the guards never honour;
 * `20261208100000_rbac_map_legacy_permissions` rewrites the known ones.
 */
export async function findUnmappedLegacyPermissions(
  tx: Pick<Db, 'permission'>,
): Promise<LegacyPermission[]> {
  const permissions = await tx.permission.findMany({
    include: { roles: { include: { role: true } } },
  });
  return permissions
    .filter((permission) => !RESOURCE_NAME.test(permission.name))
    .map((permission) => ({
      name: permission.name,
      roles: permission.roles.map((grant) => grant.role.name).sort(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Idempotent: creates the permission catalog, the default roles and their
 * grants, gives every role-less active user the default role and (optionally)
 * bootstraps the first administrator. Existing grants are only ever widened,
 * so operator customisations survive a re-run.
 */
export async function seedRbac(
  prisma: PrismaClient,
  options: SeedOptions = {},
): Promise<SeedSummary> {
  // The advisory lock already serialises concurrent runs and the application's
  // admin-removing operations; a P2002 can still surface when two runs both
  // miss a row before either took the lock, and retrying sees the winner's row.
  for (let attempt = 1; ; attempt++) {
    try {
      return await runSeed(prisma, options);
    } catch (error) {
      const raced =
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002';
      if (!raced || attempt >= 3) throw error;
    }
  }
}

async function runSeed(
  prisma: PrismaClient,
  options: SeedOptions,
): Promise<SeedSummary> {
  return prisma.$transaction(async (tx) => {
    // Same lock as AdminInvariantService: the seed can add an administrator,
    // and must not interleave with an operation counting them.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ADMIN_LOCK_KEY})`;

    const legacy = await findUnmappedLegacyPermissions(tx);
    if (legacy.length > 0) {
      throw new UnmappedLegacyPermissionsError(legacy);
    }

    const policyChanged = await seedPolicy(tx);
    if (policyChanged) {
      await tx.rbacPolicyState.upsert({
        where: { id: 1 },
        create: { id: 1, version: BigInt(2) },
        update: { version: { increment: 1 } },
      });
    }

    const backfilledUsers = await backfillDefaultRole(tx);
    const bootstrapAdmin = await bootstrapAdminUser(tx, options);

    return { policyChanged, backfilledUsers, bootstrapAdmin };
  }, ADMIN_TX_OPTIONS);
}

async function seedPolicy(tx: Db): Promise<boolean> {
  let changed = false;
  const permissionIds = new Map<string, string>();
  const catalog = catalogByResource();

  for (const [resource, actions] of catalog) {
    const permission = await tx.permission.upsert({
      where: { name: resource },
      create: { name: resource },
      update: {},
    });
    permissionIds.set(resource, permission.id);

    const created = await tx.permissionAction.createMany({
      data: actions.map((action) => ({ permissionId: permission.id, action })),
      skipDuplicates: true,
    });
    changed ||= created.count > 0;
  }

  for (const [roleName, definition] of Object.entries(DEFAULT_ROLE_GRANTS)) {
    const existingRole = await tx.role.findUnique({
      where: { name: roleName },
    });
    const role =
      existingRole ??
      (await tx.role.create({
        data: { name: roleName, description: definition.description },
      }));
    changed ||= !existingRole;

    const wantedByResource = new Map<string, string[]>();
    for (const code of definition.codes) {
      const { resource, action } = splitPermission(code);
      wantedByResource.set(resource, [
        ...(wantedByResource.get(resource) ?? []),
        action,
      ]);
    }

    for (const [resource, wanted] of wantedByResource) {
      const permissionId = permissionIds.get(resource)!;
      const existingGrant = await tx.rolePermission.findUnique({
        where: { roleId_permissionId: { roleId: role.id, permissionId } },
        include: { actions: true },
      });

      if (!existingGrant) {
        const grant = await tx.rolePermission.create({
          data: { roleId: role.id, permissionId },
        });
        await tx.grantAction.createMany({
          data: wanted.map((action) => ({
            grantId: grant.id,
            permissionId,
            action,
          })),
        });
        changed = true;
        continue;
      }

      const have = new Set(existingGrant.actions.map((a) => a.action));
      const missing = wanted.filter((action) => !have.has(action));
      if (missing.length > 0) {
        await tx.grantAction.createMany({
          data: missing.map((action) => ({
            grantId: existingGrant.id,
            permissionId,
            action,
          })),
        });
        changed = true;
      }
    }
  }

  return changed;
}

async function backfillDefaultRole(tx: Db): Promise<number> {
  const role = await tx.role.findUnique({ where: { name: DEFAULT_USER_ROLE } });
  if (!role) return 0;

  const orphans = await tx.user.findMany({
    where: { status: UserStatus.ACTIVE, roles: { none: {} } },
    select: { id: true },
  });
  if (orphans.length === 0) return 0;

  await tx.userRole.createMany({
    data: orphans.map((user) => ({ userId: user.id, roleId: role.id })),
    skipDuplicates: true,
  });
  return orphans.length;
}

async function bootstrapAdminUser(
  tx: Db,
  options: SeedOptions,
): Promise<SeedSummary['bootstrapAdmin']> {
  const email = options.bootstrapAdminEmail?.trim().toLowerCase();
  if (!email) return 'skipped';

  const adminRole = await tx.role.findUniqueOrThrow({
    where: { name: ADMIN_ROLE },
  });

  const existing = await tx.user.findUnique({ where: { email } });
  if (existing) {
    const has = await tx.userRole.findUnique({
      where: { userId_roleId: { userId: existing.id, roleId: adminRole.id } },
    });
    if (has) return 'unchanged';
    // Promoting a blocked or erased account would hand administration to
    // someone the operator already shut out (and a DELETED row is a tombstone).
    if (existing.status !== UserStatus.ACTIVE) return 'refused';
    await tx.userRole.create({
      data: { userId: existing.id, roleId: adminRole.id },
    });
    return 'promoted';
  }

  if (!options.bootstrapAdminPassword) {
    throw new Error(
      'BOOTSTRAP_ADMIN_PASSWORD is required to create the bootstrap administrator',
    );
  }

  const user = await tx.user.create({
    data: {
      email,
      passwordHash: await argon2.hash(options.bootstrapAdminPassword),
    },
  });
  await tx.userRole.create({
    data: { userId: user.id, roleId: adminRole.id },
  });
  return 'created';
}
