import { ConflictException, NotFoundException } from '@nestjs/common';

import { JobStatus, UserStatus } from '@/generated/prisma/client';

import { UserDeletionService } from './user-deletion.service';

describe('UserDeletionService', () => {
  let tx: any;
  let prisma: any;
  let invariant: { guarded: jest.Mock };
  let service: UserDeletionService;

  const job = (overrides: Record<string, unknown> = {}) => ({
    id: 'job-1',
    userId: 'u1',
    status: JobStatus.PENDING,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    completedAt: null,
    ...overrides,
  });

  beforeEach(() => {
    tx = {
      user: { findUnique: jest.fn(), update: jest.fn() },
      userDeletionJob: {
        findUnique: jest.fn(),
        create: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
      },
    };
    prisma = { userDeletionJob: { findFirst: jest.fn() } };
    invariant = { guarded: jest.fn((fn: any) => fn(tx)) };
    service = new UserDeletionService(prisma, invariant as never);
  });

  it('marks the user DELETING and queues a job inside the admin guard', async () => {
    tx.user.findUnique.mockResolvedValue({
      id: 'u1',
      status: UserStatus.ACTIVE,
    });
    tx.userDeletionJob.create.mockResolvedValue(job());

    const { job: view, created } = await service.start('u1', 'admin', 'k1');

    expect(invariant.guarded).toHaveBeenCalled();
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: { status: UserStatus.DELETING },
    });
    expect(tx.userDeletionJob.create).toHaveBeenCalledWith({
      data: { userId: 'u1', idempotencyKey: 'k1' },
    });
    expect(created).toBe(true);
    expect(view).toMatchObject({ jobId: 'job-1', status: 'deleting' });
  });

  it('propagates the last-admin 409 from the guard and queues nothing', async () => {
    tx.user.findUnique.mockResolvedValue({
      id: 'u1',
      status: UserStatus.ACTIVE,
    });
    tx.userDeletionJob.create.mockResolvedValue(job());
    invariant.guarded.mockImplementation(async (fn: any) => {
      await fn(tx);
      throw new ConflictException({ code: 'last_admin' });
    });

    await expect(service.start('u1', 'admin', 'k1')).rejects.toBeInstanceOf(
      ConflictException,
    );
    // The real guard rolls the transaction back; this proves the service
    // does its writes through the guarded transaction, not the global client.
    expect(prisma.userDeletionJob).not.toHaveProperty('create');
    expect(tx.user.update).toHaveBeenCalled();
  });

  it('replays the original job for a repeated Idempotency-Key', async () => {
    tx.userDeletionJob.findUnique.mockResolvedValue(
      job({ status: JobStatus.DONE, completedAt: new Date() }),
    );

    const { job: view, created } = await service.start('u1', 'admin', 'k1');

    expect(created).toBe(false);
    expect(view.status).toBe('deleted');
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it('answers 409 deletion_in_progress when no matching key is given', async () => {
    tx.user.findUnique.mockResolvedValue({
      id: 'u1',
      status: UserStatus.DELETING,
    });

    await expect(service.start('u1', 'admin')).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'deletion_in_progress' }),
    });
    await expect(service.start('u1', 'admin')).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('resets a FAILED job to PENDING with a fresh attempt budget', async () => {
    tx.user.findUnique.mockResolvedValue({
      id: 'u1',
      status: UserStatus.DELETING,
    });
    tx.userDeletionJob.findFirst.mockResolvedValue(
      job({ status: JobStatus.FAILED }),
    );
    tx.userDeletionJob.update.mockResolvedValue(job());
    const inTx = jest.fn();

    const result = await service.start('u1', 'admin', undefined, inTx);

    expect(tx.userDeletionJob.update).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      data: expect.objectContaining({
        status: JobStatus.PENDING,
        attempts: 0,
        lockedUntil: null,
      }),
    });
    expect(result).toMatchObject({ resumed: true, created: false });
    expect(inTx).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ id: 'job-1' }),
    );
  });

  it('does not reset a job that is still running', async () => {
    tx.user.findUnique.mockResolvedValue({
      id: 'u1',
      status: UserStatus.DELETING,
    });
    tx.userDeletionJob.findFirst.mockResolvedValue(
      job({ status: JobStatus.RUNNING }),
    );
    await expect(service.start('u1', 'admin')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(tx.userDeletionJob.update).not.toHaveBeenCalled();
  });

  it.each([null, { id: 'u1', status: UserStatus.DELETED }])(
    '404s for a missing or already deleted user (%#)',
    async (user) => {
      tx.user.findUnique.mockResolvedValue(user);
      await expect(service.start('u1', 'admin')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    },
  );

  describe('getStatus', () => {
    it.each([
      [JobStatus.PENDING, 'deleting'],
      [JobStatus.RUNNING, 'deleting'],
      [JobStatus.DONE, 'deleted'],
      [JobStatus.FAILED, 'failed'],
    ])('maps %s to %s', async (status, expected) => {
      prisma.userDeletionJob.findFirst.mockResolvedValue(job({ status }));
      expect((await service.getStatus('u1')).status).toBe(expected);
    });

    it('scopes by job id when given and 404s when absent', async () => {
      prisma.userDeletionJob.findFirst.mockResolvedValue(null);

      await expect(service.getStatus('u1', 'job-x')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(prisma.userDeletionJob.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: 'u1', id: 'job-x' } }),
      );
    });
  });
});
