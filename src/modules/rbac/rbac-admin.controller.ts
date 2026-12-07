import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';

import { JwtAuthGuard } from '@/core/auth/jwt-auth.guard';
import type { AuthenticatedRequest } from '@/core/auth/jwt-auth.guard';
import { ZodValidationPipe } from '@/core/validation/zod-validation.pipe';

import { createGrantSchema, updateGrantSchema } from './dto/grant.dto';
import type { CreateGrantDto, UpdateGrantDto } from './dto/grant.dto';
import {
  createPermissionSchema,
  updatePermissionSchema,
} from './dto/permission.dto';
import type {
  CreatePermissionDto,
  UpdatePermissionDto,
} from './dto/permission.dto';
import { createRoleSchema, updateRoleSchema } from './dto/role.dto';
import type { CreateRoleDto, UpdateRoleDto } from './dto/role.dto';
import { RbacAdminService } from './rbac-admin.service';
import { PERMISSIONS } from './permission-catalog';
import { PermissionGuard } from './permission.guard';
import { RequirePermission } from './require-permission.decorator';
import { setUserRolesSchema } from './dto/user-roles.dto';
import type { SetUserRolesDto } from './dto/user-roles.dto';

@Controller('admin/rbac')
@UseGuards(JwtAuthGuard, PermissionGuard)
@RequirePermission(PERMISSIONS.RBAC_MANAGE)
export class RbacAdminController {
  constructor(private readonly rbacAdmin: RbacAdminService) {}

  @Get('roles')
  listRoles() {
    return this.rbacAdmin.listRoles();
  }

  @Post('roles')
  async createRole(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(createRoleSchema)) dto: CreateRoleDto,
  ) {
    return this.rbacAdmin.createRole(req.user.id, dto);
  }

  @Put('roles/:roleId')
  async updateRole(
    @Req() req: AuthenticatedRequest,
    @Param('roleId') roleId: string,
    @Body(new ZodValidationPipe(updateRoleSchema)) dto: UpdateRoleDto,
  ) {
    return this.rbacAdmin.updateRole(req.user.id, roleId, dto);
  }

  @Delete('roles/:roleId')
  @HttpCode(204)
  async deleteRole(
    @Req() req: AuthenticatedRequest,
    @Param('roleId') roleId: string,
  ) {
    await this.rbacAdmin.deleteRole(req.user.id, roleId);
  }

  @Get('permissions')
  listPermissions() {
    return this.rbacAdmin.listPermissions();
  }

  @Post('permissions')
  async createPermission(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(createPermissionSchema))
    dto: CreatePermissionDto,
  ) {
    return this.rbacAdmin.createPermission(req.user.id, dto);
  }

  @Put('permissions/:permissionId')
  async updatePermission(
    @Req() req: AuthenticatedRequest,
    @Param('permissionId') permissionId: string,
    @Body(new ZodValidationPipe(updatePermissionSchema))
    dto: UpdatePermissionDto,
  ) {
    return this.rbacAdmin.updatePermission(req.user.id, permissionId, dto);
  }

  @Delete('permissions/:permissionId')
  @HttpCode(204)
  async deletePermission(
    @Req() req: AuthenticatedRequest,
    @Param('permissionId') permissionId: string,
  ) {
    await this.rbacAdmin.deletePermission(req.user.id, permissionId);
  }

  @Get('grants')
  listGrants() {
    return this.rbacAdmin.listGrants();
  }

  @Post('grants')
  async createGrant(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(createGrantSchema)) dto: CreateGrantDto,
  ) {
    return this.rbacAdmin.createGrant(req.user.id, dto);
  }

  @Put('grants/:grantId')
  async updateGrant(
    @Req() req: AuthenticatedRequest,
    @Param('grantId') grantId: string,
    @Body(new ZodValidationPipe(updateGrantSchema)) dto: UpdateGrantDto,
  ) {
    return this.rbacAdmin.updateGrant(req.user.id, grantId, dto);
  }

  @Delete('grants/:grantId')
  @HttpCode(204)
  async deleteGrant(
    @Req() req: AuthenticatedRequest,
    @Param('grantId') grantId: string,
  ) {
    await this.rbacAdmin.deleteGrant(req.user.id, grantId);
  }

  @Get('users/:userId/roles')
  listUserRoles(@Param('userId', ParseUUIDPipe) userId: string) {
    return this.rbacAdmin.listUserRoles(userId);
  }

  @Put('users/:userId/roles')
  setUserRoles(
    @Req() req: AuthenticatedRequest,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body(new ZodValidationPipe(setUserRolesSchema)) dto: SetUserRolesDto,
  ) {
    return this.rbacAdmin.setUserRoles(req.user.id, userId, dto.roleIds);
  }

  @Delete('users/:userId/roles/:roleId')
  @HttpCode(204)
  async removeUserRole(
    @Req() req: AuthenticatedRequest,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Param('roleId', ParseUUIDPipe) roleId: string,
  ) {
    await this.rbacAdmin.removeUserRole(req.user.id, userId, roleId);
  }
}
