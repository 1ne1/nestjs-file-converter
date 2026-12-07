import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';

import type { AuthenticatedRequest } from '@/core/auth/jwt-auth.guard';
import { UserStatus } from '@/generated/prisma/client';

import { UsersController } from './users.controller';

const ME = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

function buildRequest(
  id: string,
  file?: () => Promise<unknown>,
): AuthenticatedRequest {
  return {
    user: { id, email: 'me@example.com' },
    file: file ?? jest.fn(),
  } as unknown as AuthenticatedRequest;
}

const user = (overrides: Record<string, unknown> = {}) => ({
  id: OTHER,
  email: 'o@example.com',
  status: UserStatus.ACTIVE,
  photoKey: null,
  ...overrides,
});

describe('UsersController', () => {
  let usersService: Record<string, jest.Mock>;
  let rbac: { hasPermission: jest.Mock };
  let photos: Record<string, jest.Mock>;
  let deletion: Record<string, jest.Mock>;
  let controller: UsersController;
  let res: { header: jest.Mock; clearCookie: jest.Mock };

  beforeEach(() => {
    usersService = {
      findById: jest.fn(),
      update: jest.fn(),
      toSafeProfile: jest.fn((u: unknown) => ({ safe: u })),
      initiateEmailChange: jest.fn().mockResolvedValue({ challengeId: 'c1' }),
      confirmEmailChange: jest.fn().mockResolvedValue({ id: ME }),
      initiateSelfDelete: jest.fn().mockResolvedValue({ challengeId: 'c2' }),
      confirmSelfDelete: jest
        .fn()
        .mockResolvedValue({ job: { jobId: 'job-1' }, created: true }),
    };
    rbac = { hasPermission: jest.fn().mockResolvedValue(true) };
    photos = {
      replace: jest.fn().mockResolvedValue({ id: ME }),
      remove: jest.fn().mockResolvedValue({ id: ME }),
      open: jest.fn().mockResolvedValue('photo-stream'),
    };
    deletion = {
      start: jest.fn().mockResolvedValue({ job: { jobId: 'job-9' } }),
      getStatus: jest.fn().mockResolvedValue({ status: 'deleting' }),
    };
    res = { header: jest.fn(), clearCookie: jest.fn() };

    controller = new UsersController(
      usersService as never,
      rbac as never,
      photos as never,
      deletion as never,
      { get: () => 1024 } as never,
    );
  });

  describe('getProfile', () => {
    it('returns the safe profile for self without a permission check', async () => {
      usersService.findById.mockResolvedValue(user({ id: ME }));

      const result = await controller.getProfile(ME, buildRequest(ME));

      expect(result).toEqual({ safe: user({ id: ME }) });
      expect(rbac.hasPermission).not.toHaveBeenCalled();
    });

    it('requires users@read_any for another user', async () => {
      rbac.hasPermission.mockResolvedValue(false);
      await expect(
        controller.getProfile(OTHER, buildRequest(ME)),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(rbac.hasPermission).toHaveBeenCalledWith(ME, 'users@read_any');
    });

    it('404s for an unknown user', async () => {
      usersService.findById.mockResolvedValue(null);
      await expect(
        controller.getProfile(OTHER, buildRequest(ME)),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('updateProfile', () => {
    it('lets users change their own displayName only', async () => {
      usersService.findById.mockResolvedValue(user({ id: ME }));
      usersService.update.mockResolvedValue({ id: ME });

      await controller.updateProfile(ME, buildRequest(ME), {
        displayName: 'New',
      });

      expect(usersService.update).toHaveBeenCalledWith(
        ME,
        { displayName: 'New' },
        ME,
      );
    });

    it.each(['email', 'status'] as const)(
      'forbids self-updating %s',
      async (field) => {
        await expect(
          controller.updateProfile(ME, buildRequest(ME), {
            [field]: field === 'email' ? 'a@b.c' : 'BLOCKED',
          } as never),
        ).rejects.toBeInstanceOf(ForbiddenException);
      },
    );

    it('requires users@update_any for another user and allows admin fields', async () => {
      usersService.findById.mockResolvedValue(user());
      usersService.update.mockResolvedValue(user());

      await controller.updateProfile(OTHER, buildRequest(ME), {
        status: 'BLOCKED',
      });

      expect(rbac.hasPermission).toHaveBeenCalledWith(ME, 'users@update_any');
      expect(usersService.update).toHaveBeenCalledWith(
        OTHER,
        { status: 'BLOCKED' },
        ME,
      );
    });

    it('denies an admin without the permission', async () => {
      rbac.hasPermission.mockResolvedValue(false);
      await expect(
        controller.updateProfile(OTHER, buildRequest(ME), {}),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it.each([UserStatus.DELETED, UserStatus.DELETING])(
      'refuses to modify a %s account',
      async (status) => {
        usersService.findById.mockResolvedValue(user({ status }));
        await expect(
          controller.updateProfile(OTHER, buildRequest(ME), {
            status: 'ACTIVE',
          }),
        ).rejects.toBeInstanceOf(ConflictException);
        expect(usersService.update).not.toHaveBeenCalled();
      },
    );

    it('404s for an unknown user', async () => {
      usersService.findById.mockResolvedValue(null);
      await expect(
        controller.updateProfile(OTHER, buildRequest(ME), {}),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('photo', () => {
    const upload = (bytes: Buffer | Error) =>
      buildRequest(ME, () =>
        Promise.resolve({
          toBuffer:
            bytes instanceof Error
              ? () => Promise.reject(bytes)
              : () => Promise.resolve(bytes),
        }),
      );

    it('stores an uploaded photo for self', async () => {
      usersService.findById.mockResolvedValue(user({ id: ME }));

      await controller.uploadPhoto(ME, upload(Buffer.from('img')));

      expect(photos.replace).toHaveBeenCalledWith(
        user({ id: ME }),
        Buffer.from('img'),
      );
    });

    it('requires users@photo_update_any for someone else', async () => {
      rbac.hasPermission.mockResolvedValue(false);
      await expect(
        controller.uploadPhoto(OTHER, upload(Buffer.from('x'))),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(rbac.hasPermission).toHaveBeenCalledWith(
        ME,
        'users@photo_update_any',
      );
    });

    it('400s when no file is sent', async () => {
      usersService.findById.mockResolvedValue(user({ id: ME }));
      await expect(
        controller.uploadPhoto(
          ME,
          buildRequest(ME, () => Promise.resolve(undefined)),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('maps a truncated oversized upload to 413 and rethrows other errors', async () => {
      usersService.findById.mockResolvedValue(user({ id: ME }));

      const tooLarge = Object.assign(new Error('limit'), {
        code: 'FST_REQ_FILE_TOO_LARGE',
      });
      await expect(
        controller.uploadPhoto(ME, upload(tooLarge)),
      ).rejects.toBeInstanceOf(PayloadTooLargeException);
      await expect(
        controller.uploadPhoto(ME, upload(new Error('boom'))),
      ).rejects.toThrow('boom');
    });

    it('removes the photo', async () => {
      usersService.findById.mockResolvedValue(user({ id: ME }));
      await controller.deletePhoto(ME, buildRequest(ME));
      expect(photos.remove).toHaveBeenCalled();
    });

    it('streams the photo with safe headers', async () => {
      usersService.findById.mockResolvedValue(user({ id: ME }));

      const result = await controller.getPhoto(
        ME,
        buildRequest(ME),
        res as never,
      );

      expect(result).toBe('photo-stream');
      expect(res.header).toHaveBeenCalledWith('Content-Type', 'image/webp');
      expect(res.header).toHaveBeenCalledWith(
        'X-Content-Type-Options',
        'nosniff',
      );
    });

    it('404s for photos of unknown users', async () => {
      usersService.findById.mockResolvedValue(null);
      await expect(
        controller.getPhoto(ME, buildRequest(ME), res as never),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('email change', () => {
    it('initiates for self only', async () => {
      const result = await controller.initiateEmailChange(
        ME,
        buildRequest(ME),
        { newEmail: 'n@x.com' },
      );
      expect(result).toEqual({ requiresConfirmation: true, challengeId: 'c1' });

      await expect(
        controller.initiateEmailChange(OTHER, buildRequest(ME), {
          newEmail: 'n@x.com',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('confirms via OTP and via link for self only', async () => {
      await controller.confirmEmailChangeOtp(ME, buildRequest(ME), {
        challengeId: 'c1',
        code: '123456',
      });
      await controller.confirmEmailChangeOtp(ME, buildRequest(ME), {
        challengeId: 'c1',
        token: 't',
      });
      expect(usersService.confirmEmailChange).toHaveBeenCalledTimes(2);

      await expect(
        controller.confirmEmailChangeOtp(OTHER, buildRequest(ME), {
          challengeId: 'c1',
          code: '1',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        controller.confirmEmailChangeOtp(OTHER, buildRequest(ME), {
          challengeId: 'c1',
          token: 't',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('delete', () => {
    it('starts a confirmation challenge when deleting self', async () => {
      const result = await controller.remove(ME, buildRequest(ME), undefined);

      expect(result).toEqual({ requiresConfirmation: true, challengeId: 'c2' });
      expect(deletion.start).not.toHaveBeenCalled();
    });

    it('queues erasure for an admin and returns the job (202)', async () => {
      const result = await controller.remove(OTHER, buildRequest(ME), 'key-1');

      expect(rbac.hasPermission).toHaveBeenCalledWith(ME, 'users@delete_any');
      expect(deletion.start).toHaveBeenCalledWith(OTHER, ME, 'key-1');
      expect(result).toEqual({ jobId: 'job-9' });
    });

    it('denies deleting others without users@delete_any', async () => {
      rbac.hasPermission.mockResolvedValue(false);
      await expect(
        controller.remove(OTHER, buildRequest(ME), undefined),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('rejects a malformed Idempotency-Key', async () => {
      await expect(
        controller.remove(OTHER, buildRequest(ME), 'bad key!'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('confirms self-deletion via OTP and clears the session cookies', async () => {
      const result = await controller.confirmDeleteOtp(
        ME,
        buildRequest(ME),
        { challengeId: 'c2', code: '123456' },
        'key-2',
        res as never,
      );

      expect(usersService.confirmSelfDelete).toHaveBeenCalledWith(
        ME,
        'c2',
        '123456',
        'key-2',
      );
      expect(result).toEqual({ jobId: 'job-1' });
      expect(res.clearCookie).toHaveBeenCalledWith('access_token', {
        path: '/',
      });
      expect(res.clearCookie).toHaveBeenCalledWith('refresh_token', {
        path: '/auth/refresh',
      });
    });

    it('confirms self-deletion via magic link token', async () => {
      await controller.confirmDeleteOtp(
        ME,
        buildRequest(ME),
        { challengeId: 'c2', token: 'tok' },
        undefined,
        res as never,
      );
      expect(usersService.confirmSelfDelete).toHaveBeenCalledWith(
        ME,
        'c2',
        'tok',
        undefined,
      );
    });

    it('GET confirmation links render an inert page without side effects', () => {
      const reply = { header: jest.fn() };
      expect(controller.deletePage(reply as never)).toContain('<button');
      expect(controller.emailChangePage(reply as never)).toContain('<button');
      expect(usersService.confirmSelfDelete).not.toHaveBeenCalled();
      expect(usersService.confirmEmailChange).not.toHaveBeenCalled();
    });

    it('only the owner can confirm', async () => {
      await expect(
        controller.confirmDeleteOtp(
          OTHER,
          buildRequest(ME),
          { challengeId: 'c', code: '1' },
          undefined,
          res as never,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        controller.confirmDeleteOtp(
          OTHER,
          buildRequest(ME),
          { challengeId: 'c', token: 't' },
          undefined,
          res as never,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('deletion status', () => {
    it('requires users@deletion_status_any for someone else', async () => {
      await controller.deletionStatus(OTHER, buildRequest(ME));
      expect(rbac.hasPermission).toHaveBeenCalledWith(
        ME,
        'users@deletion_status_any',
      );
      expect(deletion.getStatus).toHaveBeenCalledWith(OTHER);
    });

    it('can be polled by job id without authentication', async () => {
      await controller.deletionStatusByJob(OTHER, 'job-1');
      expect(deletion.getStatus).toHaveBeenCalledWith(OTHER, 'job-1');
    });
  });
});
