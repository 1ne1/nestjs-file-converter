'use strict';
/**
 * Phase 4 RBAC behaviour on real Postgres, on scratch databases (the tests
 * change global admin state and hold the admin advisory lock).
 */
process.env.E2E_ADMIN_URL =
  process.env.DATABASE_URL ??
  'postgresql://postgres:postgres@localhost:5432/postgres';
const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { startScratchApp } = require('./scratch-app.cjs');
const { createScratchDb, applyMigrations } = require('./migration-harness.cjs');
const { dist } = require('./helpers.cjs');

const ADMIN_LOCK_KEY = 7_201_101;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Holds the admin advisory lock in its own transaction until release(). */
async function holdAdminLock(url) {
  const client = new Client({ connectionString: url });
  await client.connect();
  await client.query('BEGIN');
  await client.query('SELECT pg_advisory_xact_lock($1)', [ADMIN_LOCK_KEY]);
  return {
    async release() {
      await client.query('COMMIT');
      await client.end();
    },
  };
}

/** Resolves to 'pending' if `promise` has not settled within `ms`. */
const settledWithin = (promise, ms) =>
  Promise.race([
    promise.then((v) => ({ value: v })),
    sleep(ms).then(() => 'pending'),
  ]);

describe('RBAC (scratch DB)', () => {
  let ctx;
  let admin;
  let rbac;
  let pg;

  before(async () => {
    ctx = await startScratchApp();
    admin = await ctx.helpers.loginAdmin(ctx.fastify);
    rbac = ctx.app.get(dist('modules/rbac/rbac.service').RbacService);
    pg = new Client({ connectionString: ctx.dbUrl });
    await pg.connect();
  });
  after(async () => {
    await pg?.end();
    await ctx?.close();
  });

  const post = (url, json) => admin.c.post(url, { json });
  const put = (url, json) => admin.c.put(url, { json });

  describe('grants need explicit actions (bug 11)', () => {
    let permission;
    let role;
    let user;

    before(async () => {
      permission = (
        await post('/admin/rbac/permissions', {
          name: 'widgets',
          actions: ['read', 'write'],
        })
      ).body;
      role = (await post('/admin/rbac/roles', { name: 'widget-editor' })).body;
      user = await ctx.helpers.registerUser(ctx.fastify, 'widgets');
      const assigned = await put(`/admin/rbac/users/${user.id}/roles`, {
        roleIds: [role.id],
      });
      assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
    });

    for (const [name, body] of Object.entries({
      'an empty actions list': { actions: [] },
      'no actions at all': {},
      'actions and all together': { actions: ['read'], all: true },
      'all: false': { all: false },
    })) {
      it(`400 for ${name}, and nothing is written`, async () => {
        const res = await post('/admin/rbac/grants', {
          roleId: role.id,
          permissionId: permission.id,
          ...body,
        });
        assert.equal(res.status, 400, JSON.stringify(res.body));
        const { rows } = await pg.query(
          `SELECT 1 FROM "RolePermission" WHERE "roleId" = $1`,
          [role.id],
        );
        assert.equal(rows.length, 0);
      });
    }

    it("'all: true' writes the actions out and does not follow later additions", async () => {
      const created = await post('/admin/rbac/grants', {
        roleId: role.id,
        permissionId: permission.id,
        all: true,
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.deepEqual(created.body.actions, ['read', 'write']);
      assert.equal(await rbac.hasPermission(user.id, 'widgets@read'), true);

      const widened = await put(`/admin/rbac/permissions/${permission.id}`, {
        actions: ['read', 'write', 'export'],
      });
      assert.equal(widened.status, 200, JSON.stringify(widened.body));

      const grants = (await admin.c.get('/admin/rbac/grants')).body;
      const grant = grants.find((g) => g.id === created.body.id);
      assert.deepEqual(grant.actions, ['read', 'write']);
      assert.equal(await rbac.hasPermission(user.id, 'widgets@export'), false);
      assert.equal(await rbac.hasPermission(user.id, 'widgets@write'), true);
    });

    it('updating a grant with an empty list is refused and leaves the grant alone', async () => {
      const grant = (await admin.c.get('/admin/rbac/grants')).body.find(
        (g) => g.roleId === role.id,
      );
      const res = await put(`/admin/rbac/grants/${grant.id}`, { actions: [] });
      assert.equal(res.status, 400);
      const { rows } = await pg.query(
        `SELECT count(*)::int AS n FROM "GrantAction" WHERE "grantId" = $1`,
        [grant.id],
      );
      assert.equal(rows[0].n, 2);

      const all = await put(`/admin/rbac/grants/${grant.id}`, { all: true });
      assert.equal(all.status, 200);
      assert.deepEqual(all.body.actions, ['export', 'read', 'write']);
    });

    it('a grant row with no actions allows nothing', async () => {
      const empty =
        await pg.query(`INSERT INTO "RolePermission" ("id","roleId","permissionId","updatedAt")
        SELECT gen_random_uuid()::text, r."id", p."id", now() FROM "Role" r, "Permission" p
        WHERE r."name" = 'widget-editor' AND p."name" = 'rbac' RETURNING "id"`);
      assert.equal(empty.rowCount, 1);
      await rbac.reload();
      assert.equal(await rbac.hasPermission(user.id, 'rbac@manage'), false);
    });
  });

  describe('administrators', () => {
    it('a grant with no actions does not make its holder an administrator', async () => {
      const adminRole = (await admin.c.get('/admin/rbac/roles')).body.find(
        (r) => r.name === 'admin',
      );
      const ghost = await ctx.helpers.registerUser(ctx.fastify, 'ghost');
      const ghostRole = (await post('/admin/rbac/roles', { name: 'ghost' }))
        .body;
      await pg.query(
        `INSERT INTO "RolePermission" ("id","roleId","permissionId","updatedAt")
        SELECT gen_random_uuid()::text, $1, p."id", now() FROM "Permission" p WHERE p."name" = 'rbac'`,
        [ghostRole.id],
      );
      await put(`/admin/rbac/users/${ghost.id}/roles`, {
        roleIds: [ghostRole.id],
      });
      await pg.query(
        `DELETE FROM "UserRole" WHERE "roleId" = $1 AND "userId" <> $2`,
        [adminRole.id, admin.id],
      );

      const res = await admin.c.delete(
        `/admin/rbac/users/${admin.id}/roles/${adminRole.id}`,
      );
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(res.body.code, 'last_admin');
    });

    it('deleteRole waits for the admin lock (it can cascade-delete admin assignments)', async () => {
      const role = (await post('/admin/rbac/roles', { name: 'throwaway' }))
        .body;
      const lock = await holdAdminLock(ctx.dbUrl);
      let released = false;
      try {
        const deleting = admin.c.delete(`/admin/rbac/roles/${role.id}`);
        assert.equal(
          await settledWithin(deleting, 600),
          'pending',
          'deleteRole must queue behind the admin lock',
        );
        await lock.release();
        released = true;
        const res = await deleting;
        assert.ok(res.status === 200 || res.status === 204, String(res.status));
      } finally {
        if (!released) await lock.release();
      }
      const { rowCount } = await pg.query(
        `SELECT 1 FROM "Role" WHERE "id" = $1`,
        [role.id],
      );
      assert.equal(rowCount, 0);
    });

    it('waiting more than 5s for the admin lock is not a transaction timeout', async () => {
      const adminRole = (await admin.c.get('/admin/rbac/roles')).body.find(
        (r) => r.name === 'admin',
      );
      const user = await ctx.helpers.registerUser(ctx.fastify, 'slowlock');
      const lock = await holdAdminLock(ctx.dbUrl);
      const assigning = put(`/admin/rbac/users/${user.id}/roles`, {
        roleIds: [adminRole.id],
      });
      await sleep(6500);
      await lock.release();
      const res = await assigning;
      assert.equal(res.status, 200, JSON.stringify(res.body));
    });
  });
});

describe('seed (scratch DB, no app)', () => {
  let db;
  let prisma;
  let seedRbac;
  let PrismaClientCtor;

  before(async () => {
    // The scratch app above pointed DATABASE_URL at its own (now dropped) database.
    process.env.DATABASE_URL = process.env.E2E_ADMIN_URL;
    db = await createScratchDb();
    await applyMigrations(db.client);
    const { PrismaPg } = require('@prisma/adapter-pg');
    ({ PrismaClient: PrismaClientCtor } = dist('generated/prisma/client'));
    ({ seedRbac } = dist('modules/rbac/rbac-seed'));
    prisma = new PrismaClientCtor({
      adapter: new PrismaPg({ connectionString: db.url }),
    });
  });
  after(async () => {
    await prisma?.$disconnect();
    await db?.drop();
  });

  const opts = {
    bootstrapAdminEmail: 'boot@example.com',
    bootstrapAdminPassword: 'a-long-password-123',
  };

  it('concurrent runs on an empty database all succeed and leave one of everything', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => seedRbac(prisma, opts)),
    );
    const failures = results
      .filter((r) => r.status === 'rejected')
      .map((r) => String(r.reason));
    assert.deepEqual(failures, []);

    const count = async (sql) => (await db.client.query(sql)).rows[0].n;
    assert.equal(
      await count(
        `SELECT count(*)::int AS n FROM "User" WHERE "email" = 'boot@example.com'`,
      ),
      1,
    );
    assert.equal(
      await count(
        `SELECT count(*)::int AS n FROM "Role" WHERE "name" = 'admin'`,
      ),
      1,
    );
    assert.equal(
      results.filter((r) => r.value.bootstrapAdmin === 'created').length,
      1,
      'exactly one run creates the administrator',
    );
  });

  it('writes every default grant out explicitly', async () => {
    const { rows } = await db.client.query(
      `SELECT count(*)::int AS n FROM "RolePermission" rp
        WHERE NOT EXISTS (SELECT 1 FROM "GrantAction" ga WHERE ga."grantId" = rp."id")`,
    );
    assert.equal(rows[0].n, 0);
  });

  it('refuses to promote a BLOCKED, DELETING or DELETED account', async () => {
    for (const status of ['BLOCKED', 'DELETING', 'DELETED']) {
      const email = `${status.toLowerCase()}@example.com`;
      await db.client.query(
        `INSERT INTO "User" ("id","email","passwordHash","status","updatedAt") VALUES ($1,$2,'h',$3::"UserStatus",now())`,
        [`u-${status}`, email, status],
      );
      const summary = await seedRbac(prisma, { bootstrapAdminEmail: email });
      assert.equal(summary.bootstrapAdmin, 'refused', status);
      const { rowCount } = await db.client.query(
        `SELECT 1 FROM "UserRole" WHERE "userId" = $1`,
        [`u-${status}`],
      );
      assert.equal(rowCount, 0, `${status} user must not get a role`);
    }
  });

  it('still promotes an ACTIVE account', async () => {
    await db.client.query(
      `INSERT INTO "User" ("id","email","passwordHash","updatedAt") VALUES ('u-act','act@example.com','h',now())`,
    );
    const summary = await seedRbac(prisma, {
      bootstrapAdminEmail: 'act@example.com',
    });
    assert.equal(summary.bootstrapAdmin, 'promoted');
  });

  it('takes the admin advisory lock', async () => {
    const lock = await holdAdminLock(db.url);
    let released = false;
    try {
      const seeding = seedRbac(prisma, opts);
      assert.equal(
        await settledWithin(seeding, 700),
        'pending',
        'the seed must wait for the admin lock',
      );
      await lock.release();
      released = true;
      await seeding;
    } finally {
      if (!released) await lock.release();
    }
  });
});
