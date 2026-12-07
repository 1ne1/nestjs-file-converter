import { Global, Module } from '@nestjs/common';

import { AdminInvariantService } from './admin-invariant.service';
import { PermissionGuard } from './permission.guard';
import { RbacAdminController } from './rbac-admin.controller';
import { RbacAdminService } from './rbac-admin.service';
import { RbacService } from './rbac.service';

@Global()
@Module({
  controllers: [RbacAdminController],
  providers: [
    RbacService,
    RbacAdminService,
    PermissionGuard,
    AdminInvariantService,
  ],
  exports: [RbacService, PermissionGuard, AdminInvariantService],
})
export class RbacModule {}
