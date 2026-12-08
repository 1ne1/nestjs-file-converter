import { randomBytes } from 'node:crypto';

import { Injectable, OnModuleInit } from '@nestjs/common';
import * as argon2 from 'argon2';

import { PrismaService } from '@/core/database/prisma.service';
import { StorageService } from '@/core/storage/storage.service';
import { UserStatus } from '@/generated/prisma/client';
import { avatarPrefix } from '@/modules/users/user-photo.service';

import { UserEraser, UserErasureRegistry } from './user-eraser';

@Injectable()
export class PhotoEraser implements UserEraser, OnModuleInit {
  readonly name = 'profile-photo';
  readonly order = 20;

  constructor(
    private readonly registry: UserErasureRegistry,
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  onModuleInit() {
    this.registry.register(this);
  }

  async erase(userId: string): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { photoKey: true },
    });
    if (user?.photoKey) {
      await this.storage.delete(user.photoKey);
      await this.prisma.user.update({
        where: { id: userId },
        data: { photoKey: null },
      });
    }
  }
}

/**
 * Runs after the tombstone: from then on every avatar write is refused (the
 * user row is DELETED), so sweeping the user's whole prefix removes objects
 * orphaned by replace races or crashed uploads that no row points at.
 */
@Injectable()
export class AvatarPrefixEraser implements UserEraser, OnModuleInit {
  readonly name = 'avatar-prefix-sweep';
  readonly order = 110;

  constructor(
    private readonly registry: UserErasureRegistry,
    private readonly storage: StorageService,
  ) {}

  onModuleInit() {
    this.registry.register(this);
  }

  async erase(userId: string): Promise<void> {
    await this.storage.deletePrefix(avatarPrefix(userId));
  }
}

@Injectable()
export class RolesEraser implements UserEraser, OnModuleInit {
  readonly name = 'role-assignments';
  readonly order = 30;

  constructor(
    private readonly registry: UserErasureRegistry,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit() {
    this.registry.register(this);
  }

  async erase(userId: string): Promise<void> {
    await this.prisma.userRole.deleteMany({ where: { userId } });
  }
}

@Injectable()
export class ChallengesEraser implements UserEraser, OnModuleInit {
  readonly name = 'email-challenges';
  readonly order = 40;

  constructor(
    private readonly registry: UserErasureRegistry,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit() {
    this.registry.register(this);
  }

  async erase(userId: string): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true },
    });
    // Registration challenges carry a password hash and are keyed by email.
    await this.prisma.emailChallenge.deleteMany({
      where: {
        OR: [{ userId }, ...(user ? [{ email: user.email }] : [])],
      },
    });
  }
}

/** Final step: replaces the identifying profile with an opaque tombstone. */
@Injectable()
export class ProfileTombstoneEraser implements UserEraser, OnModuleInit {
  readonly name = 'profile-tombstone';
  readonly order = 100;

  constructor(
    private readonly registry: UserErasureRegistry,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit() {
    this.registry.register(this);
  }

  async erase(userId: string): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        email: `deleted.${randomBytes(16).toString('hex')}@example.invalid`,
        displayName: null,
        photoKey: null,
        passwordHash: await argon2.hash(randomBytes(32).toString('hex')),
        status: UserStatus.DELETED,
      },
    });
  }
}
