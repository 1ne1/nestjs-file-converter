'use strict';
/**
 * #10, m9: expired-history purge on real Postgres + MinIO. Claims with a
 * lease, deletes objects outside any transaction, removes only the rows whose
 * object is gone, and backs failing rows off so they cannot starve the queue.
 */
const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  dist,
  registerUser,
  startApp,
  stopSchedulers,
} = require('./helpers.cjs');

describe('expired history purge (real Postgres + MinIO)', () => {
  let ctx;
  let prisma;
  let storage;
  let purge;
  let userId;

  before(async () => {
    ctx = await startApp();
    prisma = ctx.prisma;
    stopSchedulers(ctx.app);
    storage = ctx.app.get(dist('core/storage/storage.service').StorageService);
    purge = ctx.app.get(
      dist(
        'modules/transformation-history/transformation-history-cleanup.service',
      ).TransformationHistoryCleanupService,
    );
    userId = (await registerUser(ctx.fastify, 'purge')).id;
  });
  after(async () => ctx?.app.close());

  const day = 24 * 3600 * 1000;
  let n = 0;
  async function row({ expired, withFile = true, ageDays = 1 }) {
    const key = withFile
      ? `transformations/${userId}/purge-${Date.now()}-${n++}.json`
      : null;
    if (key) await storage.upload(key, Buffer.from('{}'), 'application/json');
    const record = await prisma.transformationHistory.create({
      data: {
        userId,
        type: 'FILE',
        sourceFormat: 'json',
        targetFormat: 'yaml',
        status: 'SUCCESS',
        fileSize: 2,
        durationMs: 1,
        fileId: key,
        saveState: key ? 'SAVED' : 'NONE',
        // lower expiresAt = older = claimed first
        expiresAt: new Date(Date.now() + (expired ? -ageDays : ageDays) * day),
      },
    });
    return { id: record.id, key };
  }
  const exists = async (id) =>
    (await prisma.transformationHistory.findUnique({ where: { id } })) !== null;
  const hasObject = async (key) => (await storage.list(key)).includes(key);
  const clear = () =>
    prisma.transformationHistory.deleteMany({ where: { userId } });

  it('deletes only rows whose expiresAt is in the past, with their objects', async () => {
    await clear();
    const old = await row({ expired: true });
    const oldNoFile = await row({ expired: true, withFile: false });
    const fresh = await row({ expired: false });

    await purge.purgeExpired();

    assert.equal(await exists(old.id), false);
    assert.equal(await exists(oldNoFile.id), false);
    assert.equal(
      await hasObject(old.key),
      false,
      'expired object must be deleted from S3',
    );
    assert.equal(await exists(fresh.id), true, 'unexpired row must survive');
    assert.equal(
      await hasObject(fresh.key),
      true,
      'unexpired object must survive',
    );
  });

  it('holds no transaction (or row lock) while deleting from S3', async () => {
    await clear();
    await row({ expired: true });
    await row({ expired: true });
    const original = storage.delete.bind(storage);
    const seen = [];
    storage.delete = async (key) => {
      const { rows } = await ctx.prisma
        .$queryRaw`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND state LIKE 'idle in transaction%'`.then(
        (r) => ({ rows: r }),
      );
      seen.push(rows[0].n);
      return original(key);
    };
    try {
      await purge.purgeExpired();
    } finally {
      storage.delete = original;
    }
    assert.equal(seen.length, 2);
    assert.deepEqual(seen, [0, 0], 'a transaction was open across an S3 call');
  });

  it('failing rows back off and do not block healthy rows queued behind them', async () => {
    await clear();
    const poisoned = [];
    for (let i = 0; i < 120; i += 1)
      poisoned.push(await row({ expired: true, ageDays: 30 })); // oldest
    const healthy = [];
    for (let i = 0; i < 40; i += 1)
      healthy.push(await row({ expired: true, ageDays: 1 }));
    const poison = new Set(poisoned.map((p) => p.key));

    const original = storage.delete.bind(storage);
    storage.delete = async (key) => {
      if (poison.has(key)) throw new Error('s3 unavailable');
      return original(key);
    };
    try {
      await purge.purgeExpired();
      for (const h of healthy)
        assert.equal(await exists(h.id), false, 'a healthy row was starved');
      for (const p of poisoned) assert.equal(await exists(p.id), true);

      const sample = await prisma.transformationHistory.findUnique({
        where: { id: poisoned[0].id },
      });
      assert.equal(sample.purgeAttempts, 1);
      assert.equal(sample.purgeLockedUntil, null);
      assert.ok(
        sample.purgeNextAttemptAt > new Date(),
        'failed rows must be backed off',
      );

      // a second run leaves backed-off rows alone (no hot retry loop)
      await purge.purgeExpired();
      const again = await prisma.transformationHistory.findUnique({
        where: { id: poisoned[0].id },
      });
      assert.equal(again.purgeAttempts, 1);

      // once the backoff passes and S3 recovers they are purged
      await prisma.transformationHistory.updateMany({
        where: { userId },
        data: { purgeNextAttemptAt: new Date(Date.now() - 1000) },
      });
    } finally {
      storage.delete = original;
    }
    await purge.purgeExpired();
    assert.equal(
      await prisma.transformationHistory.count({ where: { userId } }),
      0,
    );
  });

  it('parallel purges claim disjoint batches and delete every row once', async () => {
    await clear();
    const rows = [];
    for (let i = 0; i < 30; i += 1)
      rows.push(
        await row({ expired: true, withFile: i % 2 === 0, ageDays: i + 1 }),
      );

    const results = await Promise.all([
      purge.purgeBatch(),
      purge.purgeBatch(),
      purge.purgeBatch(),
    ]);
    const claimed = results.reduce((sum, r) => sum + r.claimed, 0);
    const removed = results.reduce((sum, r) => sum + r.removed, 0);
    assert.equal(claimed, 30);
    assert.equal(removed, 30);
    assert.equal(
      await prisma.transformationHistory.count({ where: { userId } }),
      0,
    );
  });

  it('a claimed row whose instance died is re-offered once its lease expires', async () => {
    await clear();
    const r = await row({ expired: true });
    await prisma.transformationHistory.update({
      where: { id: r.id },
      data: { purgeLockedUntil: new Date(Date.now() + 60_000) },
    });
    assert.equal(
      (await purge.purgeBatch()).claimed,
      0,
      'a live lease must not be stolen',
    );
    await prisma.transformationHistory.update({
      where: { id: r.id },
      data: { purgeLockedUntil: new Date(Date.now() - 1000) },
    });
    assert.deepEqual(await purge.purgeBatch(), { claimed: 1, removed: 1 });
  });
});
