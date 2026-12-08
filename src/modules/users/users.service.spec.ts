import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';

import { SignedCursorService } from '@/core/pagination/signed-cursor.service';
import {
  ChallengeMethod,
  ChallengePurpose,
  Prisma,
  UserStatus,
} from '@/generated/prisma/client';

import { UsersService } from './users.service';

function makeP2002() {
  return Object.assign(
    Object.create(Prisma.PrismaClientKnownRequestError.prototype),
    { code: 'P2002', message: 'Unique constraint failed' },
  );
}

const buildUser = (overrides: Record<string, unknown> = {}) => ({
  id: 'user-1',
  email: 'alice@example.com',
  passwordHash: 'hash',
  displayName: 'Alice',
  photoKey: null as string | null,
  status: UserStatus.ACTIVE,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-02T00:00:00.000Z'),
  ...overrides,
});

describe('UsersService', () => {
  let service: UsersService;
  let prisma: any;
  let challenges: {
    create: jest.Mock;
    verify: jest.Mock;
    check: jest.Mock;
    consume: jest.Mock;
    findConsumed: jest.Mock;
  };
  let mail: { sendMail: jest.Mock };
  let adminInvariant: { guarded: jest.Mock };
  let deletion: { start: jest.Mock; getStatus?: jest.Mock };
  let cursors: SignedCursorService;

  beforeEach(() => {
    prisma = {
      user: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        findMany: jest.fn(),
      },
      userRole: { create: jest.fn() },
      role: { findUnique: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) =>
        fn(prisma),
      ),
    };
    challenges = {
      create: jest.fn(),
      verify: jest.fn(),
      check: jest.fn(),
      consume: jest.fn(),
      findConsumed: jest.fn().mockResolvedValue(null),
    };
    mail = { sendMail: jest.fn() };
    adminInvariant = {
      guarded: jest.fn((fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
    };
    deletion = { start: jest.fn() };
    cursors = new SignedCursorService({ get: () => 's'.repeat(32) } as never);

    service = new UsersService(
      prisma,
      challenges as never,
      mail as never,
      adminInvariant as never,
      { get: () => 'http://localhost:3007' } as never,
      cursors,
      deletion as never,
    );
  });

  describe('create', () => {
    it('creates the user and attaches the default role when it exists', async () => {
      prisma.user.create.mockResolvedValue(buildUser());
      prisma.role.findUnique.mockResolvedValue({ id: 'role-user' });

      await service.create('a@example.com', 'hash');

      expect(prisma.userRole.create).toHaveBeenCalledWith({
        data: { userId: 'user-1', roleId: 'role-user' },
      });
    });

    it('still creates the user when the default role has not been seeded', async () => {
      prisma.user.create.mockResolvedValue(buildUser());

      await service.create('a@example.com', 'hash');

      expect(prisma.userRole.create).not.toHaveBeenCalled();
    });
  });

  describe('lookups', () => {
    it('finds by email and id', async () => {
      prisma.user.findUnique.mockResolvedValue(buildUser());
      await service.findByEmail('a@x.com');
      await service.findById('user-1');
      expect(prisma.user.findUnique).toHaveBeenCalledWith({
        where: { email: 'a@x.com' },
      });
      expect(prisma.user.findUnique).toHaveBeenCalledWith({
        where: { id: 'user-1' },
      });
    });
  });

  describe('update', () => {
    const givenUpdated = (user = buildUser()) => {
      prisma.user.updateMany.mockResolvedValue({ count: 1 });
      prisma.user.findUniqueOrThrow.mockResolvedValue(user);
    };

    it('updates the user and returns it', async () => {
      givenUpdated(buildUser({ displayName: 'Bob' }));

      const result = await service.update('user-1', { displayName: 'Bob' });

      expect(result.displayName).toBe('Bob');
      expect(adminInvariant.guarded).not.toHaveBeenCalled();
    });

    it('only touches an account that is not deleting or deleted, in the UPDATE itself', async () => {
      givenUpdated();

      await service.update('user-1', { displayName: 'Bob' });

      expect(prisma.user.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'user-1',
          status: { notIn: [UserStatus.DELETING, UserStatus.DELETED] },
        },
        data: { displayName: 'Bob' },
      });
    });

    it('409s when the account turned out to be deleting/deleted', async () => {
      prisma.user.updateMany.mockResolvedValue({ count: 0 });
      prisma.user.findUnique.mockResolvedValue({ id: 'user-1' });

      await expect(
        service.update('user-1', { status: UserStatus.ACTIVE }),
      ).rejects.toThrow(ConflictException);
      expect(prisma.user.findUniqueOrThrow).not.toHaveBeenCalled();
    });

    it('404s when the account does not exist', async () => {
      prisma.user.updateMany.mockResolvedValue({ count: 0 });
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(
        service.update('user-1', { displayName: 'x' }),
      ).rejects.toThrow(NotFoundException);
    });

    it('runs status downgrades inside the last-admin guard', async () => {
      givenUpdated(buildUser({ status: UserStatus.BLOCKED }));

      await service.update('user-1', { status: UserStatus.BLOCKED }, 'admin');

      expect(adminInvariant.guarded).toHaveBeenCalled();
    });

    it('maps a unique-email violation to 409', async () => {
      prisma.user.updateMany.mockRejectedValue(makeP2002());
      await expect(
        service.update('user-1', { email: 'taken@example.com' }),
      ).rejects.toThrow(ConflictException);
    });

    it('rethrows unrelated errors', async () => {
      prisma.user.updateMany.mockRejectedValue(new Error('boom'));
      await expect(
        service.update('user-1', { displayName: 'x' }),
      ).rejects.toThrow('boom');
    });
  });

  describe('email change', () => {
    it('rejects an address that is already registered', async () => {
      prisma.user.findUnique.mockResolvedValue(buildUser());
      await expect(
        service.initiateEmailChange('user-1', 'taken@example.com'),
      ).rejects.toThrow(ConflictException);
    });

    it('creates an OTP challenge for the new address and mails the code', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      challenges.create.mockResolvedValue({
        challengeId: 'c1',
        secret: '123456',
      });

      const result = await service.initiateEmailChange('user-1', 'new@x.com');

      expect(result).toEqual({ challengeId: 'c1' });
      expect(challenges.create).toHaveBeenCalledWith({
        purpose: ChallengePurpose.EMAIL_CHANGE,
        method: ChallengeMethod.OTP,
        email: 'new@x.com',
        userId: 'user-1',
      });
      expect(mail.sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'new@x.com',
          text: expect.stringContaining('123456'),
        }),
      );
    });

    it('applies the new email once the challenge verifies', async () => {
      challenges.verify.mockResolvedValue({
        purpose: ChallengePurpose.EMAIL_CHANGE,
        userId: 'user-1',
        email: 'new@x.com',
      });
      prisma.user.updateMany.mockResolvedValue({ count: 1 });
      prisma.user.findUniqueOrThrow.mockResolvedValue(
        buildUser({ email: 'new@x.com' }),
      );

      const user = await service.confirmEmailChange('user-1', 'c1', '123456');

      expect(user.email).toBe('new@x.com');
    });

    it.each([
      { purpose: ChallengePurpose.LOGIN, userId: 'user-1' },
      { purpose: ChallengePurpose.EMAIL_CHANGE, userId: 'someone-else' },
    ])('rejects a challenge for the wrong purpose/user %#', async (c) => {
      challenges.verify.mockResolvedValue({ ...c, email: 'new@x.com' });
      await expect(
        service.confirmEmailChange('user-1', 'c1', 'x'),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('self delete', () => {
    it('mails a confirmation code', async () => {
      challenges.create.mockResolvedValue({
        challengeId: 'c1',
        secret: '654321',
      });

      const result = await service.initiateSelfDelete('user-1', 'a@x.com');

      expect(result).toEqual({ challengeId: 'c1' });
      expect(challenges.create).toHaveBeenCalledWith(
        expect.objectContaining({ purpose: ChallengePurpose.SELF_DELETE }),
      );
      expect(mail.sendMail).toHaveBeenCalled();
    });

    it('queues the erasure job once the challenge verifies', async () => {
      challenges.check.mockResolvedValue({
        purpose: ChallengePurpose.SELF_DELETE,
        userId: 'user-1',
      });
      deletion.start.mockResolvedValue({ job: { jobId: 'j1' }, created: true });

      const result = await service.confirmSelfDelete(
        'user-1',
        'c1',
        'x',
        'key-1',
      );

      expect(deletion.start).toHaveBeenCalledWith(
        'user-1',
        'user-1',
        'key-1',
        expect.any(Function),
      );
      expect(result.job.jobId).toBe('j1');

      // The hook consumes the challenge in the deletion's transaction and
      // records the job id on it for replays.
      const hook = deletion.start.mock.calls[0][3];
      const tx = {};
      await hook(tx, { id: 'j1' });
      expect(challenges.consume).toHaveBeenCalledWith(tx, 'c1', {
        deletionJobId: 'j1',
      });
    });

    it('replays the original job for an already consumed challenge', async () => {
      challenges.findConsumed.mockResolvedValue({
        purpose: ChallengePurpose.SELF_DELETE,
        userId: 'user-1',
        metadata: { deletionJobId: 'j9' },
      });
      deletion.getStatus = jest.fn().mockResolvedValue({ jobId: 'j9' });

      const result = await service.confirmSelfDelete('user-1', 'c1', 'x');

      expect(result).toMatchObject({ job: { jobId: 'j9' }, created: false });
      expect(deletion.start).not.toHaveBeenCalled();
      expect(challenges.check).not.toHaveBeenCalled();
    });

    it('refuses to replay a consumed challenge of another user', async () => {
      challenges.findConsumed.mockResolvedValue({
        purpose: ChallengePurpose.SELF_DELETE,
        userId: 'someone-else',
        metadata: { deletionJobId: 'j9' },
      });
      await expect(
        service.confirmSelfDelete('user-1', 'c1', 'x'),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects a challenge of another purpose or user', async () => {
      challenges.check.mockResolvedValue({
        purpose: ChallengePurpose.LOGIN,
        userId: 'user-1',
      });
      await expect(
        service.confirmSelfDelete('user-1', 'c1', 'x'),
      ).rejects.toThrow(BadRequestException);
      expect(deletion.start).not.toHaveBeenCalled();
    });
  });

  describe('toSafeProfile', () => {
    it('exposes exactly the seven canonical fields', () => {
      const profile = service.toSafeProfile(buildUser() as never);

      expect(Object.keys(profile).sort()).toEqual([
        'createdAt',
        'displayName',
        'email',
        'id',
        'photoUrl',
        'status',
        'updatedAt',
      ]);
      expect(profile.photoUrl).toBeNull();
    });

    it('builds a cache-busting proxied photo URL, never the storage key', () => {
      const profile = service.toSafeProfile(
        buildUser({ photoKey: 'avatars/user-1/secret.webp' }) as never,
      );

      expect(profile.photoUrl).toBe(
        `http://localhost:3007/users/user-1/photo?v=${new Date('2026-01-02T00:00:00.000Z').getTime()}`,
      );
      expect(JSON.stringify(profile)).not.toContain('secret.webp');
    });
  });

  describe('list', () => {
    const params = {
      limit: 2,
      sort: 'createdAt' as const,
      order: 'desc' as const,
    };
    const row = (id: string, createdAt: string) =>
      buildUser({ id, createdAt: new Date(createdAt) });

    it('orders by the sort column with an id tiebreaker and bounds by snapshot', async () => {
      prisma.user.findMany.mockResolvedValue([]);

      const result = await service.list(params);

      const args = prisma.user.findMany.mock.calls[0][0];
      expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
      expect(args.take).toBe(3);
      expect(args.where.createdAt.lte).toBeInstanceOf(Date);
      expect(result.nextCursor).toBeNull();
      expect(new Date(result.snapshotAt).getTime()).not.toBeNaN();
    });

    it('returns a signed cursor positioned on the last row of the page', async () => {
      prisma.user.findMany.mockResolvedValue([
        row('c', '2026-03-01T00:00:00.000Z'),
        row('b', '2026-02-01T00:00:00.000Z'),
        row('a', '2026-01-01T00:00:00.000Z'),
      ]);

      const result = await service.list(params);

      expect(result.items.map((i) => i.id)).toEqual(['c', 'b']);
      expect(cursors.decode(result.nextCursor!)).toMatchObject({
        v: '2026-02-01T00:00:00.000Z',
        i: 'b',
        k: 'createdAt:desc',
      });
    });

    it('continues strictly after the cursor and keeps the original snapshot', async () => {
      prisma.user.findMany.mockResolvedValue([]);
      const cursor = cursors.encode({
        v: '2026-02-01T00:00:00.000Z',
        i: 'b',
        s: '2026-04-01T00:00:00.000Z',
        k: 'createdAt:desc',
      });

      const result = await service.list({ ...params, cursor });

      const where = prisma.user.findMany.mock.calls[0][0].where;
      const at = new Date('2026-02-01T00:00:00.000Z');
      expect(where.createdAt.lte).toEqual(new Date('2026-04-01T00:00:00.000Z'));
      expect(where.AND).toEqual([
        { OR: [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: 'b' } }] },
      ]);
      expect(result.snapshotAt).toBe('2026-04-01T00:00:00.000Z');
    });

    it('supports ascending email keyset', async () => {
      prisma.user.findMany.mockResolvedValue([]);
      const cursor = cursors.encode({
        v: 'b@x.com',
        i: 'b',
        s: '2026-04-01T00:00:00.000Z',
        k: 'email:asc',
      });

      await service.list({ limit: 2, sort: 'email', order: 'asc', cursor });

      expect(prisma.user.findMany.mock.calls[0][0].where.AND).toEqual([
        {
          OR: [
            { email: { gt: 'b@x.com' } },
            { email: 'b@x.com', id: { gt: 'b' } },
          ],
        },
      ]);
    });

    it.each([
      ['forged', 'nope'],
      [
        'issued for another sort',
        undefined, // built below
      ],
    ])('rejects a %s cursor', async (_label, raw) => {
      const cursor =
        raw ??
        cursors.encode({
          v: 'x',
          i: 'b',
          s: '2026-04-01T00:00:00.000Z',
          k: 'email:asc',
        });
      await expect(service.list({ ...params, cursor })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rejects a cursor with an unparsable date', async () => {
      const cursor = cursors.encode({
        v: 'not-a-date',
        i: 'b',
        s: '2026-04-01T00:00:00.000Z',
        k: 'createdAt:desc',
      });
      await expect(service.list({ ...params, cursor })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('applies status and case-insensitive search filters', async () => {
      prisma.user.findMany.mockResolvedValue([]);

      await service.list({ ...params, q: 'ali', status: UserStatus.BLOCKED });

      const where = prisma.user.findMany.mock.calls[0][0].where;
      expect(where.status).toBe(UserStatus.BLOCKED);
      expect(where.OR).toEqual([
        { email: { contains: 'ali', mode: 'insensitive' } },
        { displayName: { contains: 'ali', mode: 'insensitive' } },
      ]);
    });
  });
});
