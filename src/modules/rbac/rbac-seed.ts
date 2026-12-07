import * as argon2 from 'argon2';

import { PrismaClient, UserStatus } from '@/generated/prisma/client';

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
  bootstrapAdmin: 'created' | 'promoted' | 'unchanged' | 'skipped';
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
  return prisma.$transaction(async (tx) => {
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
  });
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
      const allActions = catalog.get(resource) ?? [];
      const grantsEverything = wanted.length === allActions.length;

      const existingGrant = await tx.rolePermission.findUnique({
        where: { roleId_permissionId: { roleId: role.id, permissionId } },
        include: { actions: true },
      });

      if (!existingGrant) {
        const grant = await tx.rolePermission.create({
          data: { roleId: role.id, permissionId },
        });
        if (!grantsEverything) {
          await tx.grantAction.createMany({
            data: wanted.map((action) => ({
              grantId: grant.id,
              permissionId,
              action,
            })),
          });
        }
        changed = true;
        continue;
      }

      // An empty action set already means "everything"; only widen explicit sets.
      if (existingGrant.actions.length === 0) continue;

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
