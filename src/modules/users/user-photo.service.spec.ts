import {
  BadRequestException,
  NotFoundException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import sharp from 'sharp';

import { UserStatus } from '@/generated/prisma/client';

import { UserPhotoService } from './user-photo.service';

describe('UserPhotoService', () => {
  let prisma: any;
  let storage: { upload: jest.Mock; download: jest.Mock };
  let cleanup: { enqueue: jest.Mock };
  let service: UserPhotoService;
  const settings: Record<string, number> = {
    AVATAR_MAX_BYTES: 1024 * 1024,
    IMAGE_MAX_RASTER_WIDTH: 4096,
    IMAGE_MAX_RASTER_HEIGHT: 4096,
    CONVERT_TIMEOUT_SECONDS: 30,
  };

  const user = (overrides: Record<string, unknown> = {}) =>
    ({
      id: 'u1',
      status: UserStatus.ACTIVE,
      photoKey: null,
      ...overrides,
    }) as never;

  const jpeg = (width = 300, height = 200) =>
    sharp({
      create: { width, height, channels: 3, background: '#336699' },
    })
      .jpeg()
      .withMetadata({ exif: { IFD0: { Copyright: 'secret' } } })
      .toBuffer();

  let fresh: { status: UserStatus; photoKey: string | null };

  beforeEach(() => {
    fresh = { status: UserStatus.ACTIVE, photoKey: null };
    prisma = {
      user: {
        update: jest.fn().mockResolvedValue({ id: 'u1' }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'u1' }),
      },
      $queryRaw: jest.fn(() => Promise.resolve([fresh])),
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(prisma)),
    };
    storage = {
      upload: jest.fn().mockResolvedValue(undefined),
      download: jest.fn(),
    };
    cleanup = { enqueue: jest.fn().mockResolvedValue(undefined) };
    service = new UserPhotoService(
      prisma,
      storage as never,
      cleanup as never,
      { get: (key: string) => settings[key] } as never,
    );
  });

  describe('normalize', () => {
    it('produces a 1024x1024 WebP without EXIF metadata', async () => {
      const out = await service.normalize(await jpeg());
      const meta = await sharp(out).metadata();

      expect(meta.format).toBe('webp');
      expect([meta.width, meta.height]).toEqual([1024, 1024]);
      expect(meta.exif).toBeUndefined();
    });

    it('rejects oversized uploads', async () => {
      await expect(
        service.normalize(Buffer.alloc(settings.AVATAR_MAX_BYTES + 1)),
      ).rejects.toBeInstanceOf(PayloadTooLargeException);
    });

    it('rejects corrupted data', async () => {
      await expect(
        service.normalize(Buffer.from('not an image')),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects image formats outside the allow-list (e.g. GIF, SVG)', async () => {
      const gif = await sharp({
        create: { width: 4, height: 4, channels: 3, background: '#fff' },
      })
        .gif()
        .toBuffer();
      await expect(service.normalize(gif)).rejects.toBeInstanceOf(
        UnsupportedMediaTypeException,
      );
      await expect(
        service.normalize(
          Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('enforces the input pixel limit (decompression bombs)', async () => {
      settings.IMAGE_MAX_RASTER_WIDTH = 100;
      settings.IMAGE_MAX_RASTER_HEIGHT = 100;
      try {
        await expect(
          service.normalize(await jpeg(300, 200)),
        ).rejects.toBeInstanceOf(BadRequestException);
      } finally {
        settings.IMAGE_MAX_RASTER_WIDTH = 4096;
        settings.IMAGE_MAX_RASTER_HEIGHT = 4096;
      }
    });
  });

  describe('replace', () => {
    it('uploads under a private key and queues the old object in the same transaction', async () => {
      fresh.photoKey = 'avatars/u1/old.webp';
      await service.replace(
        user({ photoKey: 'avatars/u1/old.webp' }),
        await jpeg(),
      );

      const key = storage.upload.mock.calls[0][0] as string;
      expect(key).toMatch(/^avatars\/u1\/[0-9a-f-]{36}\.webp$/);
      expect(storage.upload.mock.calls[0][2]).toBe('image/webp');
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'u1' },
        data: { photoKey: key },
      });
      expect(cleanup.enqueue).toHaveBeenCalledWith(
        ['avatars/u1/old.webp'],
        prisma,
      );
    });

    it('queues the key read under the row lock, not a stale one', async () => {
      fresh.photoKey = 'avatars/u1/fresh.webp';
      await service.replace(
        user({ photoKey: 'avatars/u1/stale.webp' }),
        await jpeg(),
      );
      expect(cleanup.enqueue).toHaveBeenCalledWith(
        ['avatars/u1/fresh.webp'],
        prisma,
      );
    });

    it('404s and queues the upload when the user was deleted meanwhile', async () => {
      fresh.status = UserStatus.DELETING;
      await expect(
        service.replace(user(), await jpeg()),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(cleanup.enqueue).toHaveBeenCalledWith([
        storage.upload.mock.calls[0][0],
      ]);
    });

    it('does not queue anything when there was no previous photo', async () => {
      await service.replace(user(), await jpeg());
      expect(cleanup.enqueue).not.toHaveBeenCalled();
    });

    it('queues the freshly uploaded object when the database update fails', async () => {
      prisma.user.update.mockRejectedValue(new Error('db down'));

      await expect(service.replace(user(), await jpeg())).rejects.toThrow(
        'db down',
      );

      expect(cleanup.enqueue).toHaveBeenCalledWith([
        storage.upload.mock.calls[0][0],
      ]);
    });

    it.each([UserStatus.DELETED, UserStatus.DELETING])(
      'refuses accounts in status %s',
      async (status) => {
        await expect(
          service.replace(user({ status }), await jpeg()),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(storage.upload).not.toHaveBeenCalled();
      },
    );
  });

  describe('remove', () => {
    it('clears the key and queues the object', async () => {
      fresh.photoKey = 'avatars/u1/a.webp';
      await service.remove(user({ photoKey: 'avatars/u1/a.webp' }));

      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'u1' },
        data: { photoKey: null },
      });
      expect(cleanup.enqueue).toHaveBeenCalledWith(
        ['avatars/u1/a.webp'],
        prisma,
      );
    });

    it('is a no-op without a photo', async () => {
      await service.remove(user());
      expect(prisma.user.update).not.toHaveBeenCalled();
    });
  });

  describe('open', () => {
    it('streams the stored object', async () => {
      storage.download.mockResolvedValue('stream');
      expect(await service.open(user({ photoKey: 'k' }))).toBe('stream');
    });

    it('404s when the user has no photo', async () => {
      await expect(service.open(user())).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('404s when the object vanished from storage, rethrows other errors', async () => {
      storage.download.mockRejectedValueOnce(
        Object.assign(new Error('x'), { name: 'NoSuchKey' }),
      );
      await expect(
        service.open(user({ photoKey: 'k' })),
      ).rejects.toBeInstanceOf(NotFoundException);

      storage.download.mockRejectedValueOnce(new Error('network'));
      await expect(service.open(user({ photoKey: 'k' }))).rejects.toThrow(
        'network',
      );
    });
  });
});
