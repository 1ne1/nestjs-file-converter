'use strict';
/**
 * save=true results travel through a database outbox: PENDING -> SAVED with
 * the object really in MinIO; a broken store backs off and ends FAILED with no
 * file reference and the stray object queued for deletion; a history row that
 * vanishes while the upload is in flight leaves no object behind.
 */
const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  dist,
  multipart,
  registerUser,
  startApp,
  stopSchedulers,
} = require('./helpers.cjs');

const streamToBuffer = async (stream) => {
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  return Buffer.concat(chunks);
};

describe('save outbox (real Postgres + MinIO)', () => {
  let ctx;
  let prisma;
  let saver;
  let storage;
  let cleanup;

  before(async () => {
    ctx = await startApp();
    prisma = ctx.prisma;
    stopSchedulers(ctx.app);
    saver = ctx.app.get(
      dist('modules/transformation-history/transformation-save.service')
        .TransformationSaveService,
    );
    storage = ctx.app.get(dist('core/storage/storage.service').StorageService);
    cleanup = ctx.app.get(
      dist('core/storage/storage-cleanup.service').StorageCleanupService,
    );
  });
  after(async () => ctx?.app.close());

  async function convertWithSave() {
    const { c, id } = await registerUser(ctx.fastify, 'outbox');
    const m = multipart('a.csv', 'a,b\n1,2\n', {
      targetFormat: 'json',
      save: 'true',
    });
    const res = await c.post('/api/convert', {
      body: m.body,
      headers: m.headers,
    });
    assert.equal(res.status, 201, res.raw.toString().slice(0, 200));
    const history = await prisma.transformationHistory.findFirstOrThrow({
      where: { userId: id },
      include: { saveJob: true },
    });
    return { id, history, output: res.raw };
  }
  // Only this test's jobs: other files share the database.
  const processMine = async (history) => {
    const job = await prisma.transformationSaveJob.findUniqueOrThrow({
      where: { historyId: history.id },
    });
    await prisma.transformationSaveJob.updateMany({
      where: { id: { not: job.id }, status: 'PENDING' },
      data: { nextAttemptAt: new Date(Date.now() + 3_600_000) },
    });
    return saver.processDue(1);
  };

  it('PENDING -> SAVED, the object is in MinIO and the job is gone', async () => {
    const { history, output } = await convertWithSave();
    assert.equal(history.saveState, 'PENDING');
    assert.ok(history.saveJob);
    assert.equal(await processMine(history), 1);

    const row = await prisma.transformationHistory.findUniqueOrThrow({
      where: { id: history.id },
    });
    assert.equal(row.saveState, 'SAVED');
    assert.equal(row.fileId, history.saveJob.storageKey);
    const stored = await streamToBuffer(await storage.download(row.fileId));
    assert.deepEqual(stored, output);
    assert.equal(
      await prisma.transformationSaveJob.count({
        where: { historyId: history.id },
      }),
      0,
    );
  });

  it('a broken store backs off, then FAILED without a file; the job is deleted and cleanup queued', async () => {
    const { history } = await convertWithSave();
    const original = storage.upload;
    storage.upload = async () => {
      throw new Error('S3 down');
    };
    try {
      assert.equal(await processMine(history), 1);
      const retry = await prisma.transformationSaveJob.findUniqueOrThrow({
        where: { historyId: history.id },
      });
      assert.equal(retry.status, 'PENDING');
      assert.equal(retry.attempts, 1);
      assert.ok(retry.nextAttemptAt > new Date(), 'backs off');
      assert.match(retry.lastError, /S3 down/);
      assert.equal(
        (
          await prisma.transformationHistory.findUniqueOrThrow({
            where: { id: history.id },
          })
        ).saveState,
        'PENDING',
      );

      // Final attempt.
      await prisma.transformationSaveJob.update({
        where: { id: retry.id },
        data: { attempts: 4, nextAttemptAt: new Date() },
      });
      assert.equal(await processMine(history), 1);
    } finally {
      storage.upload = original;
    }
    const row = await prisma.transformationHistory.findUniqueOrThrow({
      where: { id: history.id },
    });
    assert.equal(row.saveState, 'FAILED');
    assert.equal(row.fileId, null);
    assert.equal(
      await prisma.transformationSaveJob.count({
        where: { historyId: history.id },
      }),
      0,
    );
    assert.equal(
      await prisma.storageCleanupJob.count({
        where: { storageKey: history.saveJob.storageKey },
      }),
      1,
    );
  });

  it('a history row that vanishes mid-upload leaves no object behind', async () => {
    const { history } = await convertWithSave();
    const key = history.saveJob.storageKey;
    const original = storage.upload;
    storage.upload = async (...args) => {
      await original.apply(storage, args);
      await prisma.transformationHistory.delete({ where: { id: history.id } });
    };
    try {
      assert.equal(await processMine(history), 1);
    } finally {
      storage.upload = original;
    }
    assert.ok(!(await storage.list(key)).includes(key), 'object was deleted');
  });

  it('one scheduler tick drains a backlog far larger than a single batch', async () => {
    const { c, id } = await registerUser(ctx.fastify, 'backlog');
    for (let i = 0; i < 35; i += 1) {
      const m = multipart('a.csv', 'a,b\n1,2\n', {
        targetFormat: 'json',
        save: 'true',
      });
      const res = await c.post('/api/convert', {
        body: m.body,
        headers: m.headers,
      });
      assert.equal(res.status, 201);
    }
    // Park jobs of other tests' users so only this backlog is due.
    await prisma.transformationSaveJob.updateMany({
      where: { history: { userId: { not: id } }, status: 'PENDING' },
      data: { nextAttemptAt: new Date(Date.now() + 3_600_000) },
    });
    await saver.tick();
    assert.equal(
      await prisma.transformationHistory.count({
        where: { userId: id, saveState: 'SAVED' },
      }),
      35,
    );
  });
});
