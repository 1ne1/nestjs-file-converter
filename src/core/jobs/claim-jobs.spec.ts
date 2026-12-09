import { JOB_LEASE_SECONDS, backoffDate, claimJobs } from './claim-jobs';

describe('claimJobs', () => {
  it('claims with SKIP LOCKED and a lease, scoped to the given table', async () => {
    const prisma = {
      $queryRawUnsafe: jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'a' }]),
    };

    const jobs = await claimJobs(prisma as never, 'UserDeletionJob', 3);

    expect(jobs).toEqual([{ id: 'a' }]);
    const [sql, lease, limit] = prisma.$queryRawUnsafe.mock.calls[1];
    expect(sql).toContain('"UserDeletionJob"');
    expect(sql).toContain('FOR UPDATE SKIP LOCKED');
    expect([lease, limit]).toEqual([JOB_LEASE_SECONDS, 3]);
  });

  it('backs off exponentially and caps at one hour', () => {
    const delay = (n: number) => backoffDate(n).getTime() - Date.now();
    expect(delay(1)).toBeGreaterThan(29_000);
    expect(delay(1)).toBeLessThanOrEqual(30_000);
    expect(delay(3)).toBeGreaterThan(119_000);
    expect(delay(50)).toBeLessThanOrEqual(3_600_000);
    expect(delay(0)).toBeLessThanOrEqual(30_000);
  });
});
