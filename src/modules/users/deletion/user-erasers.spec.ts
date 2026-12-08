import { UserStatus } from '@/generated/prisma/client';

import { UserErasureRegistry } from './user-eraser';
import {
  ChallengesEraser,
  AvatarPrefixEraser,
  PhotoEraser,
  ProfileTombstoneEraser,
  RolesEraser,
} from './user-erasers';

jest.mock('argon2', () => ({ hash: jest.fn().mockResolvedValue('tomb-hash') }));

describe('user erasers', () => {
  let prisma: any;
  let storage: { delete: jest.Mock };
  let registry: UserErasureRegistry;

  beforeEach(() => {
    prisma = {
      user: { findUnique: jest.fn(), update: jest.fn() },
      userRole: { deleteMany: jest.fn() },
      emailChallenge: { deleteMany: jest.fn() },
    };
    storage = { delete: jest.fn().mockResolvedValue(undefined) };
    registry = new UserErasureRegistry();
  });

  it('registry runs registered erasers in ascending order', async () => {
    const calls: string[] = [];
    registry.register({
      name: 'last',
      order: 100,
      erase: () => Promise.resolve(void calls.push('last')),
    });
    registry.register({
      name: 'first',
      order: 1,
      erase: () => Promise.resolve(void calls.push('first')),
    });

    await registry.eraseAll('u1');

    expect(calls).toEqual(['first', 'last']);
    expect(registry.list().map((e) => e.name)).toEqual(['first', 'last']);
  });

  it('modules self-register on init', () => {
    new PhotoEraser(registry, prisma, storage as never).onModuleInit();
    new RolesEraser(registry, prisma).onModuleInit();
    new ChallengesEraser(registry, prisma).onModuleInit();
    new ProfileTombstoneEraser(registry, prisma).onModuleInit();
    new AvatarPrefixEraser(registry, storage as never).onModuleInit();

    expect(registry.list().map((e) => e.name)).toEqual([
      'profile-photo',
      'role-assignments',
      'email-challenges',
      'profile-tombstone',
      'avatar-prefix-sweep',
    ]);
  });

  it('PhotoEraser deletes the stored object and clears the key', async () => {
    prisma.user.findUnique.mockResolvedValue({ photoKey: 'avatars/u1/a.webp' });

    await new PhotoEraser(registry, prisma, storage as never).erase('u1');

    expect(storage.delete).toHaveBeenCalledWith('avatars/u1/a.webp');
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: { photoKey: null },
    });
  });

  it('PhotoEraser is a no-op without a photo (idempotent re-run)', async () => {
    prisma.user.findUnique.mockResolvedValue({ photoKey: null });

    await new PhotoEraser(registry, prisma, storage as never).erase('u1');

    expect(storage.delete).not.toHaveBeenCalled();
  });

  it('RolesEraser removes all assignments', async () => {
    await new RolesEraser(registry, prisma).erase('u1');
    expect(prisma.userRole.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u1' },
    });
  });

  it('ChallengesEraser removes challenges by user id and by email', async () => {
    prisma.user.findUnique.mockResolvedValue({ email: 'a@x.com' });

    await new ChallengesEraser(registry, prisma).erase('u1');

    expect(prisma.emailChallenge.deleteMany).toHaveBeenCalledWith({
      where: { OR: [{ userId: 'u1' }, { email: 'a@x.com' }] },
    });
  });

  it('ChallengesEraser still works when the user row is gone', async () => {
    prisma.user.findUnique.mockResolvedValue(null);
    await new ChallengesEraser(registry, prisma).erase('u1');
    expect(prisma.emailChallenge.deleteMany).toHaveBeenCalledWith({
      where: { OR: [{ userId: 'u1' }] },
    });
  });

  it('ProfileTombstoneEraser writes an opaque, id-free tombstone', async () => {
    await new ProfileTombstoneEraser(registry, prisma).erase('u1');

    const data = prisma.user.update.mock.calls[0][0].data;
    expect(data.email).toMatch(/^deleted\.[0-9a-f]{32}@example\.invalid$/);
    expect(data.email).not.toContain('u1');
    expect(data).toMatchObject({
      displayName: null,
      photoKey: null,
      passwordHash: 'tomb-hash',
      status: UserStatus.DELETED,
    });
  });
});
