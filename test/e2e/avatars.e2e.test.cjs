'use strict';
/**
 * #5: avatar writes serialise with each other and with erasure on the user
 * row, never orphan an object, and erasure sweeps the user's whole prefix.
 */
const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const {
  dist,
  loginAdmin,
  registerUser,
  startApp,
  stopSchedulers,
} = require('./helpers.cjs');

describe('avatar races (real Postgres + MinIO)', () => {
  let ctx;
  let prisma;
  let photos;
  let storage;
  let cleanup;
  let deletion;
  let worker;

  before(async () => {
    ctx = await startApp();
    prisma = ctx.prisma;
    stopSchedulers(ctx.app);
    photos = ctx.app.get(
      dist('modules/users/user-photo.service').UserPhotoService,
    );
    storage = ctx.app.get(dist('core/storage/storage.service').StorageService);
    cleanup = ctx.app.get(
      dist('core/storage/storage-cleanup.service').StorageCleanupService,
    );
    deletion = ctx.app.get(
      dist('modules/users/deletion/user-deletion.service').UserDeletionService,
    );
    worker = ctx.app.get(
      dist('modules/users/deletion/user-deletion.worker').UserDeletionWorker,
    );
  });
  after(async () => ctx?.app.close());

  let shade = 0;
  const png = () =>
    sharp({
      create: {
        width: 32,
        height: 32,
        channels: 3,
        background: { r: (shade += 17) % 255, g: 80, b: 40 },
      },
    })
      .png()
      .toBuffer();
  const prefix = (id) => `avatars/${id}/`;
  const drain = async () => {
    while ((await cleanup.processDue(100)) > 0);
  };
  const fresh = (id) => prisma.user.findUnique({ where: { id } });

  it('replace + replace: both succeed, exactly the current avatar survives', async () => {
    for (let round = 0; round < 5; round += 1) {
      const { id } = await registerUser(ctx.fastify, 'rr');
      await photos.replace(await fresh(id), await png());
      const stale = await fresh(id); // both writers start from the same stale copy
      const [a, b] = await Promise.all([
        photos.replace(stale, await png()),
        photos.replace(stale, await png()),
      ]);
      assert.notEqual(a.photoKey, b.photoKey);
      await drain();

      const current = (await fresh(id)).photoKey;
      assert.deepEqual(
        await storage.list(prefix(id)),
        [current],
        `round ${round}`,
      );
    }
  });

  it('replace + remove: no object is left behind', async () => {
    for (let round = 0; round < 5; round += 1) {
      const { id } = await registerUser(ctx.fastify, 'rm');
      await photos.replace(await fresh(id), await png());
      const stale = await fresh(id);
      await Promise.all([
        photos.replace(stale, await png()),
        photos.remove(stale),
      ]);
      await drain();

      const current = (await fresh(id)).photoKey;
      assert.deepEqual(
        await storage.list(prefix(id)),
        current ? [current] : [],
        `round ${round}`,
      );
    }
  });

  it('a replace holding a stale ACTIVE user 404s once deletion started and leaves no object', async () => {
    const { id } = await registerUser(ctx.fastify, 'stale');
    await photos.replace(await fresh(id), await png());
    const stale = await fresh(id);
    await deletion.start(id, id);

    await assert.rejects(async () => photos.replace(stale, await png()), {
      status: 404,
    });
    await drain();
    // only the pre-deletion avatar remains, and erasure removes it
    assert.equal((await storage.list(prefix(id))).length, 1);
    await worker.processDue(50);
    await drain();
    assert.deepEqual(await storage.list(prefix(id)), []);
  });

  it('concurrent deletion + replace never leaves an avatar of an erased user', async () => {
    for (let round = 0; round < 6; round += 1) {
      const { id } = await registerUser(ctx.fastify, 'delrace');
      await photos.replace(await fresh(id), await png());
      const stale = await fresh(id);

      await Promise.all([
        photos.replace(stale, await png()).catch((error) => {
          assert.equal(error.status, 404, String(error));
        }),
        deletion.start(id, id),
      ]);
      for (let i = 0; i < 3; i += 1) {
        await worker.processDue(50);
        await drain();
      }

      const user = await fresh(id);
      assert.equal(user.status, 'DELETED', `round ${round}`);
      assert.equal(user.photoKey, null);
      assert.deepEqual(
        await storage.list(prefix(id)),
        [],
        `round ${round}: avatar of erased user in S3`,
      );
    }
  });

  it('erasure sweeps objects under the prefix that no row references', async () => {
    const { id } = await registerUser(ctx.fastify, 'orphan');
    await storage.upload(
      `${prefix(id)}orphan-a.webp`,
      await png(),
      'image/webp',
    );
    await storage.upload(
      `${prefix(id)}orphan-b.webp`,
      await png(),
      'image/webp',
    );
    const admin = await loginAdmin(ctx.fastify);
    assert.equal((await admin.c.delete(`/users/${id}`)).status, 202);
    await worker.processDue(50);

    assert.deepEqual(await storage.list(prefix(id)), []);
    assert.equal((await fresh(id)).status, 'DELETED');
  });
});
