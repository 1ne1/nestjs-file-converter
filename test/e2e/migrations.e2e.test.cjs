'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  createScratchDb,
  applyMigrations,
  migrationNames,
} = require('./migration-harness.cjs');

const PRE_EMAIL = '20260929062024_add_user_photo';
const GUARD = '20261207095900_guard_user_email_collisions';
const NORMALIZE = '20261207100000_normalize_user_emails';

async function withDb(fn) {
  const db = await createScratchDb();
  try {
    await fn(db.client, db);
  } finally {
    await db.drop();
  }
}

test('email guard sorts before the already-applied normalisation migration', () => {
  const names = migrationNames();
  assert.ok(names.includes(GUARD) && names.includes(NORMALIZE));
  assert.ok(names.indexOf(GUARD) < names.indexOf(NORMALIZE));
});

test('B1: Foo@x.com / FOO@x.com fail with a readable list and no row is touched', () =>
  withDb(async (c) => {
    await applyMigrations(c, { to: PRE_EMAIL });
    await c.query(
      `INSERT INTO "User" ("id","email","passwordHash","updatedAt") VALUES
        ('u1','Foo@x.com','h',now()),('u2','FOO@x.com','h',now()),('u3',' Bar@x.com ','h',now())`,
    );

    await assert.rejects(
      () => applyMigrations(c, { only: [GUARD] }),
      (error) => {
        assert.equal(error.migration, GUARD);
        assert.match(error.message, /foo@x\.com/);
        assert.match(error.message, /u1 <Foo@x\.com>/);
        assert.match(error.message, /u2 <FOO@x\.com>/);
        assert.doesNotMatch(error.message, /bar@x\.com/);
        return true;
      },
    );

    const { rows } = await c.query(
      `SELECT "id","email" FROM "User" ORDER BY "id"`,
    );
    assert.deepEqual(
      rows.map((r) => r.email),
      ['Foo@x.com', 'FOO@x.com', ' Bar@x.com '],
      'a failed guard must not modify any account',
    );
  }));

test('B1: without the guard the old migration aborts with a raw unique violation', () =>
  withDb(async (c) => {
    await applyMigrations(c, { to: PRE_EMAIL });
    await c.query(
      `INSERT INTO "User" ("id","email","passwordHash","updatedAt") VALUES
        ('u1','Foo@x.com','h',now()),('u2','FOO@x.com','h',now())`,
    );
    await assert.rejects(() => applyMigrations(c, { only: [NORMALIZE] }), {
      code: '23505',
    });
  }));

test('B1: after the operator resolves the collision, the migrations normalise every email', () =>
  withDb(async (c) => {
    await applyMigrations(c, { to: PRE_EMAIL });
    await c.query(
      `INSERT INTO "User" ("id","email","passwordHash","updatedAt","createdAt") VALUES
        ('u1','Foo@x.com','h',now(),'2020-01-01'),('u2','FOO@x.com','h',now(),'2021-01-01'),
        ('u3',' Bar@x.com ','h',now(),'2022-01-01')`,
    );
    await assert.rejects(() => applyMigrations(c, { only: [GUARD] }));
    await c.query(`DELETE FROM "User" WHERE "id" = 'u2'`);
    await applyMigrations(c, { from: GUARD });

    const { rows } = await c.query(
      `SELECT "id","email" FROM "User" ORDER BY "id"`,
    );
    assert.deepEqual(rows, [
      { id: 'u1', email: 'foo@x.com' },
      { id: 'u3', email: 'bar@x.com' },
    ]);
  }));

test('B1: a database that already applied the old migration (and skipped colliding rows) is caught too', () =>
  withDb(async (c) => {
    await applyMigrations(c, { to: PRE_EMAIL });
    await c.query(
      `INSERT INTO "User" ("id","email","passwordHash","updatedAt") VALUES
        ('u1','foo@x.com','h',now()),('u2','FOO@x.com','h',now())`,
    );
    await applyMigrations(c, { only: [NORMALIZE] }); // skips u2 because foo@x.com exists
    await assert.rejects(
      () => applyMigrations(c, { only: [GUARD] }),
      /u2 <FOO@x\.com>/,
    );
  }));

// ---- B2: legacy permission names -------------------------------------------

const { dist } = require('./helpers.cjs');
const RBAC_MAP = '20261208100000_rbac_map_legacy_permissions';

async function seedLegacyRbac(c) {
  // Legacy shape: dotted permission names, text[] actions, RolePermission.id.
  await c.query(`
    INSERT INTO "Role" ("id","name","updatedAt") VALUES
      ('r-admin','admin',now()),('r-custom','custom',now()),('r-editor','editor',now()),('r-ops','ops',now());
    INSERT INTO "Permission" ("id","name","actions","updatedAt") VALUES
      ('p-read','users.read','{}',now()),('p-update','users.update','{update}',now()),('p-list','users.list','{}',now()),
      ('p-manage','rbac.manage','{}',now()),('p-hist','transformations.history.admin','{}',now()),
      ('p-demo','rbac.demo','{}',now()),('p-users','users','{}',now());
    INSERT INTO "RolePermission" ("id","roleId","permissionId","actions","updatedAt") VALUES
      ('g1','r-admin','p-read','{}',now()),('g2','r-admin','p-manage','{}',now()),('g3','r-admin','p-hist','{}',now()),
      ('g4','r-custom','p-read','{}',now()),('g5','r-custom','p-demo','{}',now()),
      ('g6','r-editor','p-update','{update}',now()),
      ('g7','r-ops','p-read','{}',now()),('g8','r-ops','p-users','{}',now());
    INSERT INTO "User" ("id","email","passwordHash","updatedAt") VALUES
      ('u-custom','custom@x.com','h',now()),('u-editor','editor@x.com','h',now()),('u-ops','ops@x.com','h',now());
    INSERT INTO "UserRole" ("userId","roleId") VALUES
      ('u-custom','r-custom'),('u-editor','r-editor'),('u-ops','r-ops');
  `);
}

async function grantsOf(c, roleName) {
  const { rows } = await c.query(
    `SELECT p."name" AS resource, coalesce(array_agg(ga."action" ORDER BY ga."action") FILTER (WHERE ga."action" IS NOT NULL), '{}') AS actions
       FROM "RolePermission" rp
       JOIN "Role" r ON r."id" = rp."roleId"
       JOIN "Permission" p ON p."id" = rp."permissionId"
       LEFT JOIN "GrantAction" ga ON ga."grantId" = rp."id"
      WHERE r."name" = $1 GROUP BY p."name" ORDER BY p."name"`,
    [roleName],
  );
  return rows;
}

test('B2: legacy grants are rewritten to catalog resource@action grants', () =>
  withDb(async (c, db) => {
    await applyMigrations(c, { to: '20261207100000_normalize_user_emails' });
    await seedLegacyRbac(c);
    await applyMigrations(c, {
      from: '20261207110000_rbac_normalized_actions',
    });

    assert.deepEqual(await grantsOf(c, 'custom'), [
      { resource: 'rbac.demo', actions: [] },
      { resource: 'users', actions: ['read_any'] },
    ]);
    assert.deepEqual(await grantsOf(c, 'editor'), [
      { resource: 'users', actions: ['photo_update_any', 'update_any'] },
    ]);
    assert.deepEqual(await grantsOf(c, 'admin'), [
      { resource: 'rbac', actions: ['manage'] },
      { resource: 'transformations', actions: ['download_any', 'history_any'] },
      { resource: 'users', actions: ['read_any'] },
    ]);
    // 'ops' held a legacy all-actions `users` grant: it must keep every action
    // it could use (now written out, see 20261208120000), not be narrowed to
    // the mapped action.
    assert.deepEqual(await grantsOf(c, 'ops'), [
      {
        resource: 'users',
        actions: ['list', 'photo_update_any', 'read_any', 'update_any'],
      },
    ]);

    const { rows: legacy } = await c.query(
      `SELECT "name" FROM "Permission" WHERE "name" LIKE '%.%' ORDER BY "name"`,
    );
    assert.deepEqual(
      legacy.map((r) => r.name),
      ['rbac.demo'],
    );

    // Effective permissions through the real RbacService on real SQL.
    const { PrismaClient } = dist('generated/prisma/client');
    const { PrismaPg } = require('@prisma/adapter-pg');
    const { RbacService } = dist('modules/rbac/rbac.service');
    const { seedRbac, UnmappedLegacyPermissionsError } = dist(
      'modules/rbac/rbac-seed',
    );
    const prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: db.url }),
    });
    try {
      const config = {
        get: (k) =>
          ({
            RBAC_POLICY_POLL_SECONDS: 3600,
            RBAC_POLICY_MAX_STALE_SECONDS: 7200,
          })[k],
      };
      const rbac = new RbacService(prisma, config);
      await rbac.reload();
      assert.equal(
        await rbac.hasPermission('u-custom', 'users@read_any'),
        true,
      );
      assert.equal(await rbac.hasPermission('u-custom', 'users@list'), false);
      assert.equal(
        await rbac.hasPermission('u-editor', 'users@update_any'),
        true,
      );
      assert.equal(
        await rbac.hasPermission('u-editor', 'users@delete_any'),
        false,
      );

      // The seed must refuse to run while an unmapped legacy permission remains.
      await assert.rejects(
        () => seedRbac(prisma),
        (error) => {
          assert.ok(error instanceof UnmappedLegacyPermissionsError);
          assert.match(error.message, /rbac\.demo \(granted to: custom\)/);
          return true;
        },
      );
      assert.equal(
        (
          await c.query(
            `SELECT count(*)::int AS n FROM "Permission" WHERE "name" = 'transformations'`,
          )
        ).rows[0].n,
        1,
        'a refused seed must not have changed anything beyond the migration',
      );
      assert.equal(
        (
          await c.query(
            `SELECT count(*)::int AS n FROM "Role" WHERE "name" = 'user'`,
          )
        ).rows[0].n,
        0,
      );

      // Operator removes the unmapped permission; the seed then succeeds.
      await c.query(`DELETE FROM "Permission" WHERE "name" = 'rbac.demo'`);
      await seedRbac(prisma);
      assert.equal(
        (
          await c.query(
            `SELECT count(*)::int AS n FROM "Role" WHERE "name" = 'user'`,
          )
        ).rows[0].n,
        1,
      );
      assert.deepEqual(await grantsOf(c, 'custom'), [
        { resource: 'users', actions: ['read_any'] },
      ]);
    } finally {
      await prisma.$disconnect();
    }
  }));

test('B2: the mapping migration is a no-op on an empty catalog-only database', () =>
  withDb(async (c) => {
    await applyMigrations(c, {
      to: '20261207130000_transformation_save_outbox',
    });
    const before = (await c.query(`SELECT version FROM "RbacPolicyState"`))
      .rows[0].version;
    await applyMigrations(c, { only: [RBAC_MAP] });
    const { rows } = await c.query(
      `SELECT count(*)::int AS n FROM "Permission"`,
    );
    assert.equal(rows[0].n, 0);
    assert.ok(
      BigInt(
        (await c.query(`SELECT version FROM "RbacPolicyState"`)).rows[0]
          .version,
      ) > BigInt(before),
    );
  }));

const EXPLICIT = '20261208120000_rbac_explicit_grant_actions';

async function legacyGrantsFixture(c) {
  await c.query(`
    INSERT INTO "Permission" ("id","name","updatedAt") VALUES
      ('p-w','widgets',now()),('p-void','void',now());
    INSERT INTO "PermissionAction" ("permissionId","action") VALUES
      ('p-w','read'),('p-w','write'),('p-w','export');
    INSERT INTO "Role" ("id","name","updatedAt") VALUES
      ('r-all','all-actions',now()),('r-some','some-actions',now());
    INSERT INTO "RolePermission" ("id","roleId","permissionId","updatedAt") VALUES
      ('g-empty','r-all','p-w',now()),
      ('g-some','r-some','p-w',now()),
      ('g-void','r-all','p-void',now());
    INSERT INTO "GrantAction" ("grantId","permissionId","action") VALUES ('g-some','p-w','read');
  `);
}

test('RBAC explicit actions: an empty grant keeps its effective access, explicit grants are untouched', () =>
  withDb(async (c) => {
    await applyMigrations(c, { to: '20261208110000_history_purge_lease' });
    await legacyGrantsFixture(c);
    await c.query(
      `INSERT INTO "RbacPolicyState" ("id","version","updatedAt") VALUES (1,7,now())
         ON CONFLICT ("id") DO UPDATE SET "version" = 7`,
    );

    await applyMigrations(c, { only: [EXPLICIT] });

    assert.deepEqual(await grantsOf(c, 'all-actions'), [
      { resource: 'void', actions: [] },
      { resource: 'widgets', actions: ['export', 'read', 'write'] },
    ]);
    assert.deepEqual(await grantsOf(c, 'some-actions'), [
      { resource: 'widgets', actions: ['read'] },
    ]);
    assert.equal(
      (
        await c.query(
          `SELECT "version"::int AS v FROM "RbacPolicyState" WHERE "id" = 1`,
        )
      ).rows[0].v,
      8,
      'running instances must be told to reload',
    );

    // A later action is no longer granted implicitly.
    await c.query(
      `INSERT INTO "PermissionAction" ("permissionId","action") VALUES ('p-w','delete')`,
    );
    assert.deepEqual(
      (await grantsOf(c, 'all-actions')).find((g) => g.resource === 'widgets')
        .actions,
      ['export', 'read', 'write'],
    );
  }));

test('RBAC explicit actions: creates the policy row when there is none, and is idempotent', () =>
  withDb(async (c) => {
    await applyMigrations(c, { to: '20261208110000_history_purge_lease' });
    await c.query(`DELETE FROM "RbacPolicyState"`);
    await legacyGrantsFixture(c);

    await applyMigrations(c, { only: [EXPLICIT] });
    assert.equal(
      (
        await c.query(
          `SELECT "version"::int AS v FROM "RbacPolicyState" WHERE "id" = 1`,
        )
      ).rows[0].v,
      2,
    );

    const before = (
      await c.query(`SELECT count(*)::int AS n FROM "GrantAction"`)
    ).rows[0].n;
    await applyMigrations(c, { only: [EXPLICIT] });
    assert.equal(
      (await c.query(`SELECT count(*)::int AS n FROM "GrantAction"`)).rows[0].n,
      before,
    );
  }));

test('#33: grants that exist before the grant-id migration get unique ids instead of aborting it', () =>
  withDb(async (c) => {
    await applyMigrations(c, { to: '20260928071153_add_transformation_history' });
    await c.query(
      `INSERT INTO "Role" ("id","name","updatedAt") VALUES ('r1','a',now()),('r2','b',now())`,
    );
    await c.query(
      `INSERT INTO "Permission" ("id","name") VALUES ('p1','widgets'),('p2','gadgets')`,
    );
    await c.query(
      `INSERT INTO "RolePermission" ("roleId","permissionId") VALUES ('r1','p1'),('r1','p2'),('r2','p1')`,
    );

    await applyMigrations(c, {
      only: ['20260928094716_rbac_actions_and_grant_ids'],
    });

    const { rows } = await c.query(`SELECT "id" FROM "RolePermission"`);
    assert.equal(rows.length, 3);
    assert.equal(new Set(rows.map((r) => r.id)).size, 3);
    assert.ok(rows.every((r) => typeof r.id === 'string' && r.id.length > 0));
  }));

test('#28: the migrated schema has the indexes and the EmailChallenge foreign key the review asked for', () =>
  withDb(async (c) => {
    await applyMigrations(c);
    const { rows } = await c.query(
      `SELECT tablename, indexdef FROM pg_indexes WHERE schemaname = 'public'`,
    );
    const hasIndex = (table, columns) =>
      rows.some(
        (r) =>
          r.tablename === table &&
          r.indexdef.replaceAll('"', '').includes(`(${columns.join(', ')})`),
      );
    assert.ok(hasIndex('User', ['createdAt', 'id']), 'User(createdAt, id)');
    assert.ok(hasIndex('User', ['status']), 'User(status)');
    assert.ok(hasIndex('UserRole', ['roleId']), 'UserRole(roleId)');
    assert.ok(
      hasIndex('RolePermission', ['permissionId']),
      'RolePermission(permissionId)',
    );
    assert.ok(
      hasIndex('TransformationHistory', ['userId', 'createdAt', 'id']),
      'TransformationHistory(userId, createdAt, id)',
    );
    assert.ok(
      rows.some((r) => r.tablename === 'User' && /gin_trgm_ops/.test(r.indexdef)),
      'trigram index for the user search',
    );

    const fk = await c.query(
      `SELECT 1
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage k USING (constraint_name, table_schema)
         JOIN information_schema.constraint_column_usage u USING (constraint_name, table_schema)
        WHERE tc.constraint_type = 'FOREIGN KEY'
          AND tc.table_name = 'EmailChallenge'
          AND k.column_name = 'userId'
          AND u.table_name = 'User'`,
    );
    assert.equal(fk.rowCount, 1, 'EmailChallenge.userId -> User foreign key');
  }));
