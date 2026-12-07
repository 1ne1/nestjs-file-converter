import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { PrismaService } from '@/core/database/prisma.service';

import { splitPermission } from './permission-catalog';

interface Grant {
  /** null = every action of the permission. */
  actions: Set<string> | null;
}

interface PolicySnapshot {
  version: bigint;
  /** role name -> resource -> grant */
  roles: Map<string, Map<string, Grant>>;
  /** resource -> actions that exist for it */
  resourceActions: Map<string, Set<string>>;
}

@Injectable()
export class RbacService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RbacService.name);
  private snapshot: PolicySnapshot | null = null;
  private lastVerifiedAt = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async onModuleInit() {
    try {
      await this.reload();
    } catch (error) {
      // Fail closed: checks answer 503 until a snapshot can be loaded.
      this.logger.error(
        'Initial RBAC policy load failed',
        error instanceof Error ? error.stack : String(error),
      );
    }

    const intervalMs = this.config.get('RBAC_POLICY_POLL_SECONDS') * 1000;
    this.timer = setInterval(() => void this.sync(), intervalMs);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** Loads a consistent policy snapshot (version + data) and swaps it in atomically. */
  async reload(): Promise<void> {
    const loaded = await this.prisma.$transaction(
      async (tx) => {
        const state = await tx.rbacPolicyState.findUnique({
          where: { id: 1 },
        });
        const [roles, permissions] = await Promise.all([
          tx.role.findMany({
            include: {
              permissions: {
                include: { permission: true, actions: true },
              },
            },
          }),
          tx.permission.findMany({ include: { actions: true } }),
        ]);
        return { version: state?.version ?? BigInt(0), roles, permissions };
      },
      { isolationLevel: 'RepeatableRead' },
    );

    const resourceActions = new Map<string, Set<string>>();
    for (const permission of loaded.permissions) {
      resourceActions.set(
        permission.name,
        new Set(permission.actions.map((a) => a.action)),
      );
    }

    const roles = new Map<string, Map<string, Grant>>();
    for (const role of loaded.roles) {
      const grants = new Map<string, Grant>();
      for (const grant of role.permissions) {
        grants.set(grant.permission.name, {
          actions:
            grant.actions.length > 0
              ? new Set(grant.actions.map((a) => a.action))
              : null,
        });
      }
      roles.set(role.name, grants);
    }

    this.snapshot = { version: loaded.version, roles, resourceActions };
    this.lastVerifiedAt = Date.now();
    this.logger.log(
      `Loaded RBAC policy v${loaded.version} (${roles.size} role(s))`,
    );
  }

  /** Reloads when the persisted version differs from the loaded one. */
  async sync(): Promise<void> {
    try {
      const state = await this.prisma.rbacPolicyState.findUnique({
        where: { id: 1 },
      });
      const version = state?.version ?? BigInt(0);

      if (!this.snapshot || this.snapshot.version !== version) {
        await this.reload();
        return;
      }
      this.lastVerifiedAt = Date.now();
    } catch (error) {
      this.logger.warn(
        `RBAC policy sync failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  get policyVersion(): bigint | null {
    return this.snapshot?.version ?? null;
  }

  private requireSnapshot(): PolicySnapshot {
    const maxStaleMs = this.config.get('RBAC_POLICY_MAX_STALE_SECONDS') * 1000;
    if (!this.snapshot || Date.now() - this.lastVerifiedAt > maxStaleMs) {
      throw new ServiceUnavailableException('Authorization policy unavailable');
    }
    return this.snapshot;
  }

  async getRoleNamesForUser(userId: string): Promise<string[]> {
    const userRoles = await this.prisma.userRole.findMany({
      where: { userId },
      include: { role: true },
    });
    return userRoles.map((userRole) => userRole.role.name);
  }

  /**
   * `permission` is a `resource@action` code from the permission catalog.
   * A grant without listed actions allows every action that exists for the
   * resource; otherwise only the listed ones. Unknown actions are denied.
   */
  async hasPermission(userId: string, permission: string): Promise<boolean> {
    const { resource, action } = splitPermission(permission);
    const snapshot = this.requireSnapshot();

    if (!snapshot.resourceActions.get(resource)?.has(action)) {
      return false;
    }

    const roleNames = await this.getRoleNamesForUser(userId);

    for (const roleName of roleNames) {
      const grant = snapshot.roles.get(roleName)?.get(resource);
      if (grant && (grant.actions === null || grant.actions.has(action))) {
        return true;
      }
    }

    return false;
  }
}
