'use strict';
/**
 * Job queue behaviour on real Postgres: claiming, leases, attempt cap, and
 * recovery of a FAILED user-deletion job (#4, m5).
 */
const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  dist,
  loginAdmin,
  registerUser,
  startApp,
  stopSchedulers,
} = require('./helpers.cjs');

describe('job queue (real Postgres)', () => {
  let ctx;
  let prisma;
  let claimJobs;
  const JOB_MAX_ATTEMPTS = 5;

  before(async () => {
    ctx = await startApp();
    prisma = ctx.prisma;
    stopSchedulers(ctx.app);
    ({ claimJobs } = dist('core/jobs/claim-jobs'));
  });
  after(async () => ctx?.app.close());

  const reset = () => prisma.storageCleanupJob.deleteMany();
  const make = (data) =>
    prisma.storageCleanupJob.create({
      data: { storageKey: `k-${Math.random()}`, ...data },
    });
  const past = (s) => new Date(Date.now() - s * 1000);
  const future = (s) => new Date(Date.now() + s * 1000);

  describe('startHeartbeat', () => {
    it('extends the lease of a job this worker still owns, and not one it lost', async () => {
      const { startHeartbeat } = dist('core/jobs/claim-jobs');
      await reset();
      const job = await make({
        status: 'RUNNING',
        attempts: 1,
        lockedUntil: future(2),
      });
      const leaseOf = async () =>
        (await prisma.storageCleanupJob.findUnique({ where: { id: job.id } }))
          .lockedUntil;

      const stop = startHeartbeat(
        prisma,
        'StorageCleanupJob',
        { id: job.id, attempts: 1 },
        { leaseSeconds: 120, intervalMs: 40 },
      );
      await new Promise((r) => setTimeout(r, 300));
      assert.ok(
        new Date(await leaseOf()) > future(100),
        'lease must have been renewed to ~120s',
      );

      // Another worker re-claimed the job (attempts moved on): stop renewing.
      await prisma.storageCleanupJob.update({
        where: { id: job.id },
        data: { attempts: 2, lockedUntil: future(5) },
      });
      await new Promise((r) => setTimeout(r, 300));
      assert.ok(
        new Date(await leaseOf()) < future(30),
        'a lost job must not be renewed',
      );

      stop();
    });
  });

  describe('claimJobs', () => {
    it('claims a due PENDING job: RUNNING, attempts + 1, lease in the future', async () => {
      await reset();
      const job = await make({ nextAttemptAt: past(1) });
      const [claimed] = await claimJobs(prisma, 'StorageCleanupJob', 5);
      assert.equal(claimed.id, job.id);
      assert.equal(claimed.status, 'RUNNING');
      assert.equal(claimed.attempts, 1);
      assert.ok(new Date(claimed.lockedUntil) > new Date());
    });

    it('honours nextAttemptAt: a job scheduled in the future is not claimed', async () => {
      await reset();
      const job = await make({ nextAttemptAt: future(60) });
      assert.deepEqual(await claimJobs(prisma, 'StorageCleanupJob', 5), []);
      await prisma.storageCleanupJob.update({
        where: { id: job.id },
        data: { nextAttemptAt: past(1) },
      });
      assert.equal((await claimJobs(prisma, 'StorageCleanupJob', 5)).length, 1);
    });

    it('does not claim a RUNNING job whose lease is still valid, but reclaims an expired one', async () => {
      await reset();
      const live = await make({
        status: 'RUNNING',
        attempts: 1,
        lockedUntil: future(120),
      });
      const dead = await make({
        status: 'RUNNING',
        attempts: 2,
        lockedUntil: past(5),
      });
      const claimed = await claimJobs(prisma, 'StorageCleanupJob', 5);
      assert.deepEqual(
        claimed.map((j) => j.id),
        [dead.id],
      );
      assert.equal(claimed[0].attempts, 3);
      assert.equal(
        (await prisma.storageCleanupJob.findUnique({ where: { id: live.id } }))
          .attempts,
        1,
      );
    });

    it('does not claim FAILED or DONE jobs', async () => {
      await reset();
      await make({ status: 'FAILED', attempts: 5 });
      await make({ status: 'DONE' });
      assert.deepEqual(await claimJobs(prisma, 'StorageCleanupJob', 5), []);
    });

    it('a worker that dies on the final attempt is failed (and reported), not re-claimed forever', async () => {
      await reset();
      const job = await make({
        status: 'RUNNING',
        attempts: JOB_MAX_ATTEMPTS,
        lockedUntil: past(5),
      });
      const exhausted = [];
      const claimed = await claimJobs(prisma, 'StorageCleanupJob', 5, {
        onExhausted: async (jobs) => void exhausted.push(...jobs),
      });
      assert.deepEqual(claimed, []);
      assert.deepEqual(
        exhausted.map((j) => j.id),
        [job.id],
      );
      const after = await prisma.storageCleanupJob.findUnique({
        where: { id: job.id },
      });
      assert.equal(after.status, 'FAILED');
      assert.match(after.lastError, /final attempt/);
      // and a second poll does not resurrect it
      assert.deepEqual(await claimJobs(prisma, 'StorageCleanupJob', 5), []);
    });

    it('parallel claimers receive disjoint jobs and every job exactly once', async () => {
      await reset();
      for (let i = 0; i < 40; i += 1)
        await make({ nextAttemptAt: past(i + 1) });
      const batches = await Promise.all(
        Array.from({ length: 6 }, () =>
          claimJobs(prisma, 'StorageCleanupJob', 10),
        ),
      );
      const ids = batches.flat().map((j) => j.id);
      assert.equal(new Set(ids).size, ids.length, 'a job was claimed twice');
      assert.equal(
        ids.length,
        40,
        `claimed ${ids.length} of 40; per claimer: ${batches.map((b) => b.length).join(',')}`,
      );
    });
  });

  describe('user deletion job recovery', () => {
    it('an administrator retry resets a FAILED job so the deletion completes', async () => {
      const admin = await loginAdmin(ctx.fastify);
      const victim = await registerUser(ctx.fastify, 'failedjob');
      const { UserDeletionWorker } = dist(
        'modules/users/deletion/user-deletion.worker',
      );
      const worker = ctx.app.get(UserDeletionWorker);

      const first = await admin.c.delete(`/users/${victim.id}`);
      assert.equal(first.status, 202);
      await prisma.userDeletionJob.update({
        where: { id: first.body.jobId },
        data: {
          status: 'FAILED',
          attempts: JOB_MAX_ATTEMPTS,
          lastError: 'boom',
        },
      });
      assert.equal(
        (await admin.c.get(`/users/${victim.id}/deletion-status`)).body.status,
        'failed',
      );

      const retry = await admin.c.delete(`/users/${victim.id}`);
      assert.equal(retry.status, 202, JSON.stringify(retry.body));
      assert.equal(retry.body.jobId, first.body.jobId);
      const reset = await prisma.userDeletionJob.findUnique({
        where: { id: first.body.jobId },
      });
      assert.equal(reset.status, 'PENDING');
      assert.equal(reset.attempts, 0);

      assert.ok((await worker.processDue()) >= 1);
      assert.equal(
        (await prisma.user.findUnique({ where: { id: victim.id } })).status,
        'DELETED',
      );
      const done = await prisma.userDeletionJob.findUnique({
        where: { id: first.body.jobId },
      });
      assert.equal(done.status, 'DONE');
      assert.ok(done.completedAt);
      assert.equal(done.lockedUntil, null);
    });

    it('a RUNNING (not failed) job still answers 409 deletion_in_progress', async () => {
      const admin = await loginAdmin(ctx.fastify);
      const victim = await registerUser(ctx.fastify, 'running');
      const first = await admin.c.delete(`/users/${victim.id}`);
      assert.equal(first.status, 202);
      const second = await admin.c.delete(`/users/${victim.id}`);
      assert.equal(second.status, 409);
      assert.equal(second.body.code, 'deletion_in_progress');
    });
  });
});
