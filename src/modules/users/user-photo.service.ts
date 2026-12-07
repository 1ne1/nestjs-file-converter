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
import { User, UserStatus } from '@/generated/prisma/client';

const AVATAR_SIZE = 1024;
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
    const newKey = `avatars/${user.id}/${randomUUID()}.webp`;

    await this.storage.upload(newKey, processed, 'image/webp');

    try {
      return await this.prisma.$transaction(async (tx) => {
        const updated = await tx.user.update({
          where: { id: user.id },
          data: { photoKey: newKey },
        });
        // Same transaction: the old object is queued exactly when it is orphaned.
        if (user.photoKey) {
          await this.cleanup.enqueue([user.photoKey], tx);
        }
        return updated;
      });
    } catch (error) {
      await this.cleanup.enqueue([newKey]).catch(() => undefined);
      throw error;
    }
  }

  async remove(user: User): Promise<User> {
    this.assertEditable(user);
    if (!user.photoKey) return user;

    const photoKey = user.photoKey;
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.user.update({
        where: { id: user.id },
        data: { photoKey: null },
      });
      await this.cleanup.enqueue([photoKey], tx);
      return updated;
    });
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
