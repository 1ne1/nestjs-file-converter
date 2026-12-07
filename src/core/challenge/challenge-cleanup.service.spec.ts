import { ChallengeCleanupService } from './challenge-cleanup.service';

describe('ChallengeCleanupService', () => {
  it('purges challenges expired or consumed more than a day ago', async () => {
    const prisma = {
      emailChallenge: { deleteMany: jest.fn().mockResolvedValue({ count: 3 }) },
    };
    const service = new ChallengeCleanupService(prisma as never);

    expect(await service.purge()).toBe(3);

    const where = prisma.emailChallenge.deleteMany.mock.calls[0][0].where;
    expect(where.OR).toHaveLength(2);
    expect(where.OR[0].expiresAt.lt).toBeInstanceOf(Date);
  });

  it('reports zero and never throws when the database fails', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const prisma = {
      emailChallenge: {
        deleteMany: jest.fn().mockRejectedValue(new Error('x')),
      },
    };
    const service = new ChallengeCleanupService(prisma as never);

    expect(await service.purge()).toBe(0);
  });
});
