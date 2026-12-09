'use strict';
/**
 * A deletion worker that loses its lease mid-erasure (stall, DB blip) while a
 * second worker takes the job over: both run the idempotent erasers, only the
 * owner of the current attempt may record the outcome, and the final state is
 * the same as an uninterrupted run.
 */
process.env.E2E_ADMIN_URL =
  process.env.DATABASE_URL ??
  'postgresql://postgres:postgres@localhost:5432/postgres';
const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { startScratchApp } = require('./scratch-app.cjs');
const { dist, stopSchedulers } = require('./helpers.cjs');

describe('deletion lease takeover (scratch DB + MinIO)', () => {
  let ctx, worker, registry, photos, storage;

  before(async () => {
    ctx = await startScratchApp();
    stopSchedulers(ctx.app);
    worker = ctx.app.get(
      dist('modules/users/deletion/user-deletion.worker').UserDeletionWorker,
    );
    registry = ctx.app.get(
      dist('modules/users/deletion/user-eraser').UserErasureRegistry,
    );
    photos = ctx.app.get(
      dist('modules/users/user-photo.service').UserPhotoService,
    );
    storage = ctx.app.get(dist('core/storage/storage.service').StorageService);
  });
  after(async () => ctx?.close());

  async function userWithWork(label) {
    const { c, id } = await ctx.helpers.registerUser(ctx.fastify, label);
    const img = await sharp({
      create: { width: 16, height: 16, channels: 3, background: '#445566' },
    })
      .png()
      .toBuffer();
    const user = await ctx.prisma.user.findUniqueOrThrow({ where: { id } });
    await photos.replace(user, img);
    assert.ok(
      (await storage.list(`avatars/${id}/`)).length > 0,
      'avatar uploaded',
    );
    await ctx.prisma.transformationHistory.create({
      data: {
        user: { connect: { id } },
        type: 'FILE',
        sourceFormat: 'csv',
        targetFormat: 'json',
        status: 'SUCCESS',
        fileSize: 1,
        durationMs: 1,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    return { c, id };
  }
  const startDeletion = async (id) => {
    const svc = ctx.app.get(
      dist('modules/users/deletion/user-deletion.service').UserDeletionService,
    );
    const { job } = await svc.start(id, 'admin', `k-${id}`);
    return job.jobId;
  };

  for (const outcome of ['succeeds', 'fails']) {
    it(`the stale worker ${outcome} after another worker finished the job: final state is the clean one`, async () => {
      const { id } = await userWithWork(`take-${outcome}`);
      const jobId = await startDeletion(id);

      // Worker A: claims the job, then stalls inside erasure.
      const original = registry.eraseAll.bind(registry);
      let release;
      const gate = new Promise((r) => (release = r));
      let first = true;
      registry.eraseAll = async (uid) => {
        if (first) {
          first = false;
          await gate;
          if (outcome === 'fails') throw new Error('stale worker blew up');
        }
        return original(uid);
      };
      let aDone;
      try {
        aDone = worker.processDue(1);
        // Wait until A holds the job.
        for (let i = 0; i < 100; i++) {
          const j = await ctx.prisma.userDeletionJob.findUnique({
            where: { id: jobId },
          });
          if (j.status === 'RUNNING') break;
          await new Promise((r) => setTimeout(r, 20));
        }
        // A's lease expires (no heartbeat reached the DB): B takes over.
        await ctx.prisma.userDeletionJob.update({
          where: { id: jobId },
          data: { lockedUntil: new Date(Date.now() - 1000) },
        });
        assert.equal(await worker.processDue(1), 1, 'B claimed the job');
        const afterB = await ctx.prisma.userDeletionJob.findUniqueOrThrow({
          where: { id: jobId },
        });
        assert.equal(afterB.status, 'DONE');
        assert.equal(afterB.attempts, 2);

        release();
        await aDone; // stale A finishes (or fails) now
      } finally {
        registry.eraseAll = original;
        release?.();
      }

      const job = await ctx.prisma.userDeletionJob.findUniqueOrThrow({
        where: { id: jobId },
      });
      assert.equal(job.status, 'DONE', 'stale worker did not overwrite B');
      assert.equal(job.attempts, 2);
      assert.equal(job.lastError, null);
      const user = await ctx.prisma.user.findUniqueOrThrow({ where: { id } });
      assert.equal(user.status, 'DELETED');
      assert.equal(user.photoKey, null);
      assert.equal(user.displayName, null);
      assert.match(user.email, /^deleted\..+@example\.invalid$/);
      assert.equal(
        await ctx.prisma.transformationHistory.count({ where: { userId: id } }),
        0,
      );
      assert.deepEqual(await storage.list(`avatars/${id}/`), []);
    });
  }

  it('two workers running the erasers at the same time end in the same clean state', async () => {
    const { id } = await userWithWork('race-both');
    await startDeletion(id);
    await Promise.all([
      ...Array.from({ length: 2 }, () => registry.eraseAll(id)),
    ]);
    const user = await ctx.prisma.user.findUniqueOrThrow({ where: { id } });
    assert.equal(user.status, 'DELETED');
    assert.equal(
      await ctx.prisma.transformationHistory.count({ where: { userId: id } }),
      0,
    );
    assert.deepEqual(await storage.list(`avatars/${id}/`), []);
  });
});
