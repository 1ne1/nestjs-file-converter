import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  PayloadTooLargeException,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { FastifyReply } from 'fastify';

import { JwtAuthGuard } from '@/core/auth/jwt-auth.guard';
import type { AuthenticatedRequest } from '@/core/auth/jwt-auth.guard';
import {
  confirmChallengeLinkSchema,
  confirmChallengeOtpSchema,
} from '@/core/challenge/dto/confirm-challenge.dto';
import type {
  ConfirmChallengeLinkDto,
  ConfirmChallengeOtpDto,
} from '@/core/challenge/dto/confirm-challenge.dto';
import { ConfigService } from '@/core/config/config.service';
import { isFileTooLargeError } from '@/core/http/multipart-field';
import { SENSITIVE_THROTTLE } from '@/core/throttler/sensitive-throttle';
import { ZodValidationPipe } from '@/core/validation/zod-validation.pipe';
import { UserStatus } from '@/generated/prisma/client';
import { PERMISSIONS } from '@/modules/rbac/permission-catalog';
import { RbacService } from '@/modules/rbac/rbac.service';

import { UserDeletionService } from './deletion/user-deletion.service';
import { initiateEmailChangeSchema } from './dto/initiate-email-change.dto';
import type { InitiateEmailChangeDto } from './dto/initiate-email-change.dto';
import { updateUserSchema } from './dto/update-user.dto';
import type { UpdateUserDto } from './dto/update-user.dto';
import { UserPhotoService } from './user-photo.service';
import { UsersService } from './users.service';

const SELF_UPDATABLE_FIELDS = ['displayName'] as const;
const ADMIN_UPDATABLE_FIELDS = ['displayName', 'email', 'status'] as const;

@Controller('users')
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly rbac: RbacService,
    private readonly photos: UserPhotoService,
    private readonly deletion: UserDeletionService,
    private readonly config: ConfigService,
  ) {}

  @Get(':userId')
  @UseGuards(JwtAuthGuard)
  async getProfile(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    await this.requireSelfOrPermission(req, userId, PERMISSIONS.USERS_READ_ANY);

    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new NotFoundException();
    }

    return this.usersService.toSafeProfile(user);
  }

  @Patch(':userId')
  @UseGuards(JwtAuthGuard)
  async updateProfile(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(updateUserSchema)) dto: UpdateUserDto,
  ) {
    const isSelf = req.user.id === userId;
    let allowedFields: readonly string[] = SELF_UPDATABLE_FIELDS;

    if (!isSelf) {
      await this.requirePermission(req, PERMISSIONS.USERS_UPDATE_ANY);
      allowedFields = ADMIN_UPDATABLE_FIELDS;
    }

    const forbiddenField = Object.keys(dto).find(
      (field) => !allowedFields.includes(field),
    );
    if (forbiddenField) {
      throw new ForbiddenException(`Cannot update field: ${forbiddenField}`);
    }

    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new NotFoundException();
    }
    // A deleted/deleting account is immutable: no resurrecting tombstones.
    if (
      user.status === UserStatus.DELETED ||
      user.status === UserStatus.DELETING
    ) {
      throw new ConflictException('User is deleted or being deleted');
    }

    const updated = await this.usersService.update(userId, dto, req.user.id);

    return this.usersService.toSafeProfile(updated);
  }

  @Put(':userId/photo')
  @UseGuards(JwtAuthGuard)
  async uploadPhoto(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    await this.requireSelfOrPermission(
      req,
      userId,
      PERMISSIONS.USERS_PHOTO_UPDATE_ANY,
    );
    const user = await this.requireUser(userId);

    const file = await req.file({
      limits: { fileSize: this.config.get('AVATAR_MAX_BYTES') },
    });
    if (!file) {
      throw new BadRequestException('file is required');
    }

    let buffer: Buffer;
    try {
      buffer = await file.toBuffer();
    } catch (error) {
      if (isFileTooLargeError(error)) {
        throw new PayloadTooLargeException('Uploaded photo is too large');
      }
      throw error;
    }

    return this.usersService.toSafeProfile(
      await this.photos.replace(user, buffer),
    );
  }

  @Delete(':userId/photo')
  @UseGuards(JwtAuthGuard)
  async deletePhoto(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    await this.requireSelfOrPermission(
      req,
      userId,
      PERMISSIONS.USERS_PHOTO_UPDATE_ANY,
    );
    const user = await this.requireUser(userId);

    return this.usersService.toSafeProfile(await this.photos.remove(user));
  }

  @Get(':userId/photo')
  @UseGuards(JwtAuthGuard)
  async getPhoto(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    await this.requireSelfOrPermission(req, userId, PERMISSIONS.USERS_READ_ANY);
    const user = await this.requireUser(userId);

    const stream = await this.photos.open(user);
    res.header('Content-Type', 'image/webp');
    res.header('Cache-Control', 'private, max-age=300');
    res.header('X-Content-Type-Options', 'nosniff');
    return stream;
  }

  @Post(':userId/email-change')
  @Throttle(SENSITIVE_THROTTLE)
  @UseGuards(JwtAuthGuard)
  async initiateEmailChange(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(initiateEmailChangeSchema))
    dto: InitiateEmailChangeDto,
  ) {
    this.requireSelf(req, userId);

    const { challengeId } = await this.usersService.initiateEmailChange(
      userId,
      dto.newEmail,
    );

    return { requiresConfirmation: true, challengeId };
  }

  @Post(':userId/email-change/confirm')
  @Throttle(SENSITIVE_THROTTLE)
  @UseGuards(JwtAuthGuard)
  async confirmEmailChangeOtp(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(confirmChallengeOtpSchema))
    dto: ConfirmChallengeOtpDto,
  ) {
    this.requireSelf(req, userId);

    const user = await this.usersService.confirmEmailChange(
      userId,
      dto.challengeId,
      dto.code,
    );

    return this.usersService.toSafeProfile(user);
  }

  @Get(':userId/email-change/confirm')
  @Throttle(SENSITIVE_THROTTLE)
  @UseGuards(JwtAuthGuard)
  async confirmEmailChangeLink(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Req() req: AuthenticatedRequest,
    @Query(new ZodValidationPipe(confirmChallengeLinkSchema))
    query: ConfirmChallengeLinkDto,
  ) {
    this.requireSelf(req, userId);

    const user = await this.usersService.confirmEmailChange(
      userId,
      query.challengeId,
      query.token,
    );

    return this.usersService.toSafeProfile(user);
  }

  /**
   * Admin: queues erasure and answers 202 with the job. Self: starts a
   * confirmation challenge; erasure is queued when it is confirmed.
   */
  @Delete(':userId')
  @Throttle(SENSITIVE_THROTTLE)
  @UseGuards(JwtAuthGuard)
  @HttpCode(202)
  async remove(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Req() req: AuthenticatedRequest,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    if (req.user.id === userId) {
      const { challengeId } = await this.usersService.initiateSelfDelete(
        userId,
        req.user.email,
      );

      return { requiresConfirmation: true, challengeId };
    }

    await this.requirePermission(req, PERMISSIONS.USERS_DELETE_ANY);

    const { job } = await this.deletion.start(
      userId,
      req.user.id,
      this.parseIdempotencyKey(idempotencyKey),
    );
    return job;
  }

  @Post(':userId/delete/confirm')
  @Throttle(SENSITIVE_THROTTLE)
  @UseGuards(JwtAuthGuard)
  @HttpCode(202)
  async confirmDeleteOtp(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(confirmChallengeOtpSchema))
    dto: ConfirmChallengeOtpDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    this.requireSelf(req, userId);

    const { job } = await this.usersService.confirmSelfDelete(
      userId,
      dto.challengeId,
      dto.code,
      this.parseIdempotencyKey(idempotencyKey),
    );
    this.clearAuthCookies(res);

    return job;
  }

  @Get(':userId/delete/confirm')
  @Throttle(SENSITIVE_THROTTLE)
  @UseGuards(JwtAuthGuard)
  @HttpCode(202)
  async confirmDeleteLink(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Req() req: AuthenticatedRequest,
    @Query(new ZodValidationPipe(confirmChallengeLinkSchema))
    query: ConfirmChallengeLinkDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    this.requireSelf(req, userId);

    const { job } = await this.usersService.confirmSelfDelete(
      userId,
      query.challengeId,
      query.token,
      this.parseIdempotencyKey(idempotencyKey),
    );
    this.clearAuthCookies(res);

    return job;
  }

  /** Admin view of a user's latest deletion job. */
  @Get(':userId/deletion-status')
  @UseGuards(JwtAuthGuard)
  async deletionStatus(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    await this.requireSelfOrPermission(
      req,
      userId,
      PERMISSIONS.USERS_DELETION_STATUS_ANY,
    );
    return this.deletion.getStatus(userId);
  }

  /**
   * A user being deleted can no longer authenticate, so the unguessable job id
   * returned by the 202 response acts as the capability to poll its status.
   */
  @Get(':userId/deletion-status/:jobId')
  deletionStatusByJob(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Param('jobId', ParseUUIDPipe) jobId: string,
  ) {
    return this.deletion.getStatus(userId, jobId);
  }

  private parseIdempotencyKey(value: string | undefined): string | undefined {
    if (value === undefined) return undefined;
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(value)) {
      throw new BadRequestException('Invalid Idempotency-Key header');
    }
    return value;
  }

  private requireSelf(req: AuthenticatedRequest, userId: string): void {
    if (req.user.id !== userId) {
      throw new ForbiddenException();
    }
  }

  private async requirePermission(
    req: AuthenticatedRequest,
    permission: string,
  ): Promise<void> {
    if (!(await this.rbac.hasPermission(req.user.id, permission))) {
      throw new ForbiddenException();
    }
  }

  private async requireSelfOrPermission(
    req: AuthenticatedRequest,
    userId: string,
    permission: string,
  ): Promise<void> {
    if (req.user.id !== userId) {
      await this.requirePermission(req, permission);
    }
  }

  private async requireUser(userId: string) {
    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new NotFoundException();
    }
    return user;
  }

  private clearAuthCookies(res: FastifyReply): void {
    res.clearCookie('access_token', { path: '/' });
    res.clearCookie('refresh_token', { path: '/auth/refresh' });
    res.clearCookie('refresh_token', { path: '/' });
  }
}
