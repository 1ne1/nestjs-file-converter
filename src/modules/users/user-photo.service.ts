import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';

import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import sharp from 'sharp';

import { ConfigService } from '@/core/config/config.service';
import { PrismaService } from '@/core/database/prisma.service';
import { StorageCleanupService } from '@/core/storage/storage-cleanup.service';
import { StorageService } from '@/core/storage/storage.service';
import { Prisma, User, UserStatus } from '@/generated/prisma/client';

const AVATAR_SIZE = 1024;
export const avatarPrefix = (userId: string) => `avatars/${userId}/`;
const avatarKey = (userId: string) =>
  `${avatarPrefix(userId)}${randomUUID()}.webp`;
const ACCEPTED_FORMATS = new Set(['png', 'jpeg', 'webp']);

@Injectable()
export class UserPhotoService {
  private readonly logger = new Logger(UserPhotoService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly cleanup: StorageCleanupService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Normalises an upload to a 1024x1024 WebP with all metadata (EXIF, GPS,
   * ICC) stripped: sharp drops it unless withMetadata() is requested.
   */
  async normalize(buffer: Buffer): Promise<Buffer> {
    const maxBytes = this.config.get('AVATAR_MAX_BYTES');
    if (buffer.length > maxBytes) {
      throw new PayloadTooLargeException(
        `Photo exceeds the size limit of ${maxBytes} bytes`,
      );
    }

    const limitInputPixels =
      this.config.get('IMAGE_MAX_RASTER_WIDTH') *
      this.config.get('IMAGE_MAX_RASTER_HEIGHT');

    let format: string | undefined;
    try {
      format = (await sharp(buffer, { limitInputPixels }).metadata()).format;
    } catch {
      throw new BadRequestException('Invalid or corrupted image file');
    }
    if (!format || !ACCEPTED_FORMATS.has(format)) {
      throw new UnsupportedMediaTypeException(
        'Photo must be a PNG, JPEG or WebP image',
      );
    }

    try {
      return await sharp(buffer, { limitInputPixels })
        .timeout({ seconds: this.config.get('CONVERT_TIMEOUT_SECONDS') })
        .rotate()
        .resize(AVATAR_SIZE, AVATAR_SIZE, { fit: 'cover' })
        .webp({ quality: 85 })
        .toBuffer();
    } catch {
      throw new BadRequestException('Failed to process image');
    }
  }

  async replace(user: User, buffer: Buffer): Promise<User> {
    this.assertEditable(user);
    const processed = await this.normalize(buffer);
    const newKey = avatarKey(user.id);

    await this.storage.upload(newKey, processed, 'image/webp');

    try {
      return await this.prisma.$transaction(async (tx) => {
        // Re-read under a row lock: the caller's copy may be stale, and a
        // concurrent replace/remove/deletion must serialise with this one.
        const fresh = await this.lockUser(tx, user.id);
        const updated = await tx.user.update({
          where: { id: user.id },
          data: { photoKey: newKey },
        });
        // Same transaction: the previous object is queued exactly when it is
        // orphaned, using the key read under the lock.
        if (fresh.photoKey) {
          await this.cleanup.enqueue([fresh.photoKey], tx);
        }
        return updated;
      });
    } catch (error) {
      // Also covers "user no longer editable": the uploaded object is
      // unreferenced, so it must not outlive this request.
      await this.cleanup.enqueue([newKey]).catch(() => undefined);
      throw error;
    }
  }

  async remove(user: User): Promise<User> {
    this.assertEditable(user);

    return this.prisma.$transaction(async (tx) => {
      const fresh = await this.lockUser(tx, user.id);
      if (!fresh.photoKey)
        return tx.user.findUniqueOrThrow({ where: { id: user.id } });

      const updated = await tx.user.update({
        where: { id: user.id },
        data: { photoKey: null },
      });
      await this.cleanup.enqueue([fresh.photoKey], tx);
      return updated;
    });
  }

  /** `SELECT ... FOR UPDATE` on the user row; 404 unless still editable. */
  private async lockUser(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<{ status: UserStatus; photoKey: string | null }> {
    const [row] = await tx.$queryRaw<
      { status: UserStatus; photoKey: string | null }[]
    >`SELECT "status", "photoKey" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    if (
      !row ||
      row.status === UserStatus.DELETED ||
      row.status === UserStatus.DELETING
    ) {
      throw new NotFoundException('User not found');
    }
    return row;
  }

  async open(user: User): Promise<Readable> {
    if (!user.photoKey) {
      throw new NotFoundException('No photo');
    }
    try {
      return await this.storage.download(user.photoKey);
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        (error as { name?: string }).name === 'NoSuchKey'
      ) {
        this.logger.warn(`Photo ${user.photoKey} of ${user.id} is missing`);
        throw new NotFoundException('No photo');
      }
      throw error;
    }
  }

  private assertEditable(user: User): void {
    if (
      user.status === UserStatus.DELETED ||
      user.status === UserStatus.DELETING
    ) {
      throw new NotFoundException('User not found');
    }
  }
}
