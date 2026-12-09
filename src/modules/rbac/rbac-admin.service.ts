import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';

import { PrismaService } from '@/core/database/prisma.service';
import { Prisma, UserStatus } from '@/generated/prisma/client';

import { AdminInvariantService } from './admin-invariant.service';
import {
  CreateGrantDto,
  resolveGrantActions,
  UpdateGrantDto,
} from './dto/grant.dto';
import { CreatePermissionDto, UpdatePermissionDto } from './dto/permission.dto';
import { CreateRoleDto, UpdateRoleDto } from './dto/role.dto';
import { RbacService } from './rbac.service';

type Tx = Prisma.TransactionClient;

const PERMISSION_INCLUDE = { actions: { select: { action: true } } } as const;
const GRANT_INCLUDE = { actions: { select: { action: true } } } as const;

@Injectable()
export class RbacAdminService {
  private readonly logger = new Logger(RbacAdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly rbac: RbacService,
    private readonly invariant: AdminInvariantService,
  ) {}

  // ---- roles ---------------------------------------------------------------

  async listRoles() {
    const roles = await this.prisma.role.findMany({
      include: { permissions: { include: GRANT_INCLUDE } },
      orderBy: { name: 'asc' },
    });
    return roles.map((role) => ({
      ...role,
      permissions: role.permissions.map(toGrantView),
    }));
  }

  async createRole(actorUserId: string, dto: CreateRoleDto) {
    const role = await this.policyChange(
      (tx) => tx.role.create({ data: dto }),
      'role',
    );
    this.audit(actorUserId, 'create', 'role', role.id);
    return role;
  }

  async updateRole(actorUserId: string, roleId: string, dto: UpdateRoleDto) {
    const role = await this.policyChange(async (tx) => {
      await this.findRoleOrThrow(tx, roleId);
      return tx.role.update({ where: { id: roleId }, data: dto });
    }, 'role');
    this.audit(actorUserId, 'update', 'role', roleId);
    return role;
  }

  async deleteRole(actorUserId: string, roleId: string) {
    // Deleting a role cascades to its grants and assignments, so it must
    // serialise with the other admin-removing operations.
    await this.policyChange(
      async (tx) => {
        await this.findRoleOrThrow(tx, roleId);

        const [grantCount, assignmentCount] = await Promise.all([
          tx.rolePermission.count({ where: { roleId } }),
          tx.userRole.count({ where: { roleId } }),
        ]);

        if (grantCount > 0 || assignmentCount > 0) {
          throw new ConflictException(
            'Role has existing grants or user assignments; remove those first',
          );
        }

        await tx.role.delete({ where: { id: roleId } });
      },
      'role',
      { guardAdmins: true },
    );
    this.audit(actorUserId, 'delete', 'role', roleId);
  }

  // ---- permissions ---------------------------------------------------------

  async listPermissions() {
    const permissions = await this.prisma.permission.findMany({
      include: PERMISSION_INCLUDE,
      orderBy: { name: 'asc' },
    });
    return permissions.map(toPermissionView);
  }

  async createPermission(actorUserId: string, dto: CreatePermissionDto) {
    const permission = await this.policyChange(
      (tx) =>
        tx.permission.create({
          data: {
            name: dto.name,
            description: dto.description,
            actions: { create: dto.actions.map((action) => ({ action })) },
          },
          include: PERMISSION_INCLUDE,
        }),
      'permission',
    );
    this.audit(actorUserId, 'create', 'permission', permission.id);
    return toPermissionView(permission);
  }

  async updatePermission(
    actorUserId: string,
    permissionId: string,
    dto: UpdatePermissionDto,
  ) {
    // Grants list their actions explicitly, so adding an action never widens
    // one. Removing an action that a grant still lists is refused by the
    // composite FK (409); the admin guard stays as a backstop.
    const permission = await this.policyChange(
      (tx) => this.applyPermissionUpdate(tx, permissionId, dto),
      'permission',
      { guardAdmins: true },
    );
    this.audit(actorUserId, 'update', 'permission', permissionId);
    return toPermissionView(permission);
  }

  private async applyPermissionUpdate(
    tx: Tx,
    permissionId: string,
    dto: UpdatePermissionDto,
  ) {
    const existing = await this.findPermissionOrThrow(tx, permissionId);

    if (dto.actions) {
      const keep = new Set(dto.actions);
      const removed = existing.actions
        .map((a) => a.action)
        .filter((action) => !keep.has(action));

      // A grant that still lists a removed action is rejected by the
      // composite FK (RESTRICT) and surfaces as 409.
      if (removed.length > 0) {
        await tx.permissionAction.deleteMany({
          where: { permissionId, action: { in: removed } },
        });
      }

      const present = new Set(existing.actions.map((a) => a.action));
      const added = dto.actions.filter((action) => !present.has(action));
      if (added.length > 0) {
        await tx.permissionAction.createMany({
          data: added.map((action) => ({ permissionId, action })),
        });
      }
    }

    return tx.permission.update({
      where: { id: permissionId },
      data: { name: dto.name, description: dto.description },
      include: PERMISSION_INCLUDE,
    });
  }

  async deletePermission(actorUserId: string, permissionId: string) {
    await this.policyChange(async (tx) => {
      await this.findPermissionOrThrow(tx, permissionId);

      const grantCount = await tx.rolePermission.count({
        where: { permissionId },
      });
      if (grantCount > 0) {
        throw new ConflictException(
          'Permission has existing grants; remove those first',
        );
      }

      await tx.permission.delete({ where: { id: permissionId } });
    }, 'permission');
    this.audit(actorUserId, 'delete', 'permission', permissionId);
  }

  // ---- grants --------------------------------------------------------------

  async listGrants() {
    const grants = await this.prisma.rolePermission.findMany({
      include: { role: true, permission: true, ...GRANT_INCLUDE },
      orderBy: { createdAt: 'asc' },
    });
    return grants.map((grant) => ({
      ...grant,
      actions: grant.actions.map((a) => a.action),
    }));
  }

  async createGrant(actorUserId: string, dto: CreateGrantDto) {
    const grant = await this.policyChange(
      async (tx) => {
        await this.findRoleOrThrow(tx, dto.roleId);
        const permission = await this.findPermissionOrThrow(
          tx,
          dto.permissionId,
        );
        const actions = resolveGrantActions(
          dto,
          permission.actions.map((a) => a.action),
        );
        assertActionsBelongToPermission(permission, actions);

        const created = await tx.rolePermission.create({
          data: { roleId: dto.roleId, permissionId: dto.permissionId },
        });
        await tx.grantAction.createMany({
          data: actions.map((action) => ({
            grantId: created.id,
            permissionId: dto.permissionId,
            action,
          })),
        });
        return tx.rolePermission.findUniqueOrThrow({
          where: { id: created.id },
          include: GRANT_INCLUDE,
        });
      },
      'grant',
      { guardAdmins: true },
    );
    this.audit(actorUserId, 'create', 'grant', grant.id);
    return toGrantView(grant);
  }

  async updateGrant(actorUserId: string, grantId: string, dto: UpdateGrantDto) {
    const grant = await this.policyChange(
      async (tx) => {
        const existing = await this.findGrantOrThrow(tx, grantId);
        const permission = await this.findPermissionOrThrow(
          tx,
          existing.permissionId,
        );
        const actions = resolveGrantActions(
          dto,
          permission.actions.map((a) => a.action),
        );
        assertActionsBelongToPermission(permission, actions);

        await tx.grantAction.deleteMany({ where: { grantId } });
        await tx.grantAction.createMany({
          data: actions.map((action) => ({
            grantId,
            permissionId: existing.permissionId,
            action,
          })),
        });
        return tx.rolePermission.update({
          where: { id: grantId },
          data: {},
          include: GRANT_INCLUDE,
        });
      },
      'grant',
      { guardAdmins: true },
    );
    this.audit(actorUserId, 'update', 'grant', grantId);
    return toGrantView(grant);
  }

  async deleteGrant(actorUserId: string, grantId: string) {
    await this.policyChange(
      async (tx) => {
        await this.findGrantOrThrow(tx, grantId);
        await tx.rolePermission.delete({ where: { id: grantId } });
      },
      'grant',
      { guardAdmins: true },
    );
    this.audit(actorUserId, 'delete', 'grant', grantId);
  }

  // ---- user <-> role assignment -------------------------------------------

  async listUserRoles(userId: string) {
    await this.findAssignableUserOrThrow(this.prisma, userId, false);
    const assignments = await this.prisma.userRole.findMany({
      where: { userId },
      include: { role: true },
      orderBy: { role: { name: 'asc' } },
    });
    return assignments.map((assignment) => assignment.role);
  }

  async setUserRoles(actorUserId: string, userId: string, roleIds: string[]) {
    const result = await this.invariant.guarded(async (tx) => {
      await this.findAssignableUserOrThrow(tx, userId, true);

      const roles = await tx.role.findMany({ where: { id: { in: roleIds } } });
      if (roles.length !== roleIds.length) {
        const known = new Set(roles.map((role) => role.id));
        throw new NotFoundException(
          `Role not found: ${roleIds.filter((id) => !known.has(id)).join(', ')}`,
        );
      }

      const before = (await tx.userRole.findMany({ where: { userId } })).map(
        (assignment) => assignment.roleId,
      );

      await tx.userRole.deleteMany({
        where: { userId, roleId: { notIn: roleIds } },
      });
      await tx.userRole.createMany({
        data: roleIds.map((roleId) => ({ userId, roleId })),
        skipDuplicates: true,
      });

      return { before, roles };
    });

    this.logger.log(
      `RBAC set-roles user ${userId} by user ${actorUserId}: [${result.before.join(', ')}] -> [${roleIds.join(', ')}]`,
    );
    return result.roles;
  }

  async removeUserRole(actorUserId: string, userId: string, roleId: string) {
    await this.invariant.guarded(async (tx) => {
      await this.findAssignableUserOrThrow(tx, userId, false);

      const { count } = await tx.userRole.deleteMany({
        where: { userId, roleId },
      });
      if (count === 0) {
        throw new NotFoundException('User does not have this role');
      }
    });

    this.logger.log(
      `RBAC remove-role ${roleId} from user ${userId} by user ${actorUserId}`,
    );
  }

  // ---- internals -----------------------------------------------------------

  /**
   * Runs a roles/permissions/grants mutation in one transaction together with
   * the policy-version bump, then refreshes this instance's snapshot. The
   * refresh is best effort: the write already committed, other instances
   * converge by polling, and a failed refresh must not turn it into a 500.
   */
  private async policyChange<T>(
    operation: (tx: Tx) => Promise<T>,
    entity: string,
    options: { guardAdmins?: boolean } = {},
  ): Promise<T> {
    const run = async (tx: Tx) => {
      const result = await operation(tx);
      await tx.rbacPolicyState.upsert({
        where: { id: 1 },
        create: { id: 1, version: BigInt(2) },
        update: { version: { increment: 1 } },
      });
      return result;
    };

    let result: T;
    try {
      result = options.guardAdmins
        ? await this.invariant.guarded(run)
        : await this.prisma.$transaction(run);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(`${entity} already exists`);
      }
      throw error;
    }

    await this.rbac.sync();
    return result;
  }

  private async findRoleOrThrow(tx: Tx, roleId: string) {
    const role = await tx.role.findUnique({ where: { id: roleId } });
    if (!role) {
      throw new NotFoundException('Role not found');
    }
    return role;
  }

  private async findPermissionOrThrow(tx: Tx, permissionId: string) {
    const permission = await tx.permission.findUnique({
      where: { id: permissionId },
      include: PERMISSION_INCLUDE,
    });
    if (!permission) {
      throw new NotFoundException('Permission not found');
    }
    return permission;
  }

  private async findGrantOrThrow(tx: Tx, grantId: string) {
    const grant = await tx.rolePermission.findUnique({
      where: { id: grantId },
    });
    if (!grant) {
      throw new NotFoundException('Grant not found');
    }
    return grant;
  }

  private async findAssignableUserOrThrow(
    db: Pick<Tx, 'user'>,
    userId: string,
    forbidDeleted: boolean,
  ) {
    const user = await db.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    if (forbidDeleted && user.status === UserStatus.DELETED) {
      throw new ConflictException('Cannot assign roles to a deleted user');
    }
    return user;
  }

  private audit(
    actorUserId: string,
    operation: 'create' | 'update' | 'delete',
    entity: string,
    entityId: string,
  ): void {
    this.logger.log(
      `RBAC ${operation} ${entity} ${entityId} by user ${actorUserId}`,
    );
  }
}

function assertActionsBelongToPermission(
  permission: { actions: { action: string }[] },
  actions: string[],
): void {
  const allowed = new Set(permission.actions.map((a) => a.action));
  const unknown = actions.filter((action) => !allowed.has(action));
  if (unknown.length > 0) {
    throw new BadRequestException(
      `Actions not defined for this permission: ${unknown.join(', ')}`,
    );
  }
}

function toPermissionView<T extends { actions: { action: string }[] }>(
  permission: T,
) {
  return {
    ...permission,
    actions: permission.actions.map((a) => a.action).sort(),
  };
}

function toGrantView<T extends { actions: { action: string }[] }>(grant: T) {
  return {
    ...grant,
    actions: grant.actions.map((a) => a.action).sort(),
  };
}
