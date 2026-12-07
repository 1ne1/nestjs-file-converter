import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

import { JwtAuthGuard } from '@/core/auth/jwt-auth.guard';
import { SENSITIVE_THROTTLE } from '@/core/throttler/sensitive-throttle';
import { ZodValidationPipe } from '@/core/validation/zod-validation.pipe';
import { PERMISSIONS } from '@/modules/rbac/permission-catalog';
import { PermissionGuard } from '@/modules/rbac/permission.guard';
import { RequirePermission } from '@/modules/rbac/require-permission.decorator';

import { listUsersQuerySchema } from './dto/list-users.dto';
import type { ListUsersQuery } from './dto/list-users.dto';
import { UsersService } from './users.service';

@Controller('admin/users')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class AdminUsersController {
  constructor(private readonly usersService: UsersService) {}

  @Get()
  @Throttle(SENSITIVE_THROTTLE)
  @RequirePermission(PERMISSIONS.USERS_LIST)
  list(
    @Query(new ZodValidationPipe(listUsersQuerySchema)) query: ListUsersQuery,
  ) {
    return this.usersService.list(query);
  }
}
