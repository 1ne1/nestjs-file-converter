import {
  Controller,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { FastifyReply } from 'fastify';

import { JwtAuthGuard } from '@/core/auth/jwt-auth.guard';
import type { AuthenticatedRequest } from '@/core/auth/jwt-auth.guard';
import { SENSITIVE_THROTTLE } from '@/core/throttler/sensitive-throttle';
import { ZodValidationPipe } from '@/core/validation/zod-validation.pipe';
import {
  TransformationHistory,
  TransformationStatus,
  TransformationType,
} from '@/generated/prisma/client';
import { PERMISSIONS } from '@/modules/rbac/permission-catalog';
import { PermissionGuard } from '@/modules/rbac/permission.guard';
import { RequirePermission } from '@/modules/rbac/require-permission.decorator';
import { UsersService } from '@/modules/users/users.service';

import { listHistoryQuerySchema } from './dto/list-history.dto';
import type { ListHistoryQuery } from './dto/list-history.dto';
import { TransformationHistoryService } from './transformation-history.service';

function toListParams(userId: string, query: ListHistoryQuery) {
  return {
    userId,
    cursor: query.cursor,
    limit: query.limit,
    type: query.type
      ? (query.type.toUpperCase() as TransformationType)
      : undefined,
    sourceFormat: query.sourceFormat,
    targetFormat: query.targetFormat,
    status: query.status
      ? (query.status.toUpperCase() as TransformationStatus)
      : undefined,
    createdAtFrom: query.createdAtFrom
      ? new Date(query.createdAtFrom)
      : undefined,
    createdAtTo: query.createdAtTo ? new Date(query.createdAtTo) : undefined,
  };
}

async function sendFile(
  history: TransformationHistoryService,
  record: TransformationHistory,
  res: FastifyReply,
) {
  const { stream, contentType } = await history.getFileStream(record);

  res.header('Content-Type', contentType);
  res.header(
    'Content-Disposition',
    `attachment; filename="transformation-${record.id}.${record.targetFormat}"`,
  );

  return stream;
}

@Controller('api/transformations')
export class TransformationHistoryController {
  constructor(private readonly history: TransformationHistoryService) {}

  @Get('history')
  @Throttle(SENSITIVE_THROTTLE)
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission(PERMISSIONS.TRANSFORMATIONS_HISTORY)
  list(
    @Req() req: AuthenticatedRequest,
    @Query(new ZodValidationPipe(listHistoryQuerySchema))
    query: ListHistoryQuery,
  ) {
    return this.history.list(toListParams(req.user.id, query));
  }

  @Get('history/:itemId/download')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission(PERMISSIONS.TRANSFORMATIONS_DOWNLOAD)
  async download(
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    const record = await this.history.findById(itemId);
    if (!record) {
      throw new NotFoundException();
    }
    // Others' records are only reachable through the admin routes.
    if (record.userId !== req.user.id) {
      throw new ForbiddenException();
    }

    return sendFile(this.history, record, res);
  }
}

@Controller('admin/users/:userId/transformations/history')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TransformationHistoryAdminController {
  constructor(
    private readonly history: TransformationHistoryService,
    private readonly users: UsersService,
  ) {}

  @Get()
  @Throttle(SENSITIVE_THROTTLE)
  @RequirePermission(PERMISSIONS.TRANSFORMATIONS_HISTORY_ANY)
  async list(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Query(new ZodValidationPipe(listHistoryQuerySchema))
    query: ListHistoryQuery,
  ) {
    await this.requireUser(userId);
    return this.history.list(toListParams(userId, query));
  }

  @Get(':itemId/download')
  @RequirePermission(PERMISSIONS.TRANSFORMATIONS_DOWNLOAD_ANY)
  async download(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    await this.requireUser(userId);

    const record = await this.history.findById(itemId);
    if (!record || record.userId !== userId) {
      throw new NotFoundException();
    }

    return sendFile(this.history, record, res);
  }

  private async requireUser(userId: string): Promise<void> {
    if (!(await this.users.findById(userId))) {
      throw new NotFoundException('User not found');
    }
  }
}
