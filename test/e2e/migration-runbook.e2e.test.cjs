'use strict';
/**
 * docs/migration-runbook.md, exercised: migration 20261207120000 on a large
 * legacy-shaped database, and the "online" path (same SQL, indexes pulled out
 * and built CONCURRENTLY outside a transaction) must end in the same schema as
 * the plain `prisma migrate deploy` path. The statements are derived from the
 * real migration file, so the runbook cannot drift from it.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createScratchDb, applyMigrations } = require('./migration-harness.cjs');

const TARGET = '20261207120000_users_profile_deletion_jobs';
const PRE = '20261207100000_normalize_user_emails';
const USERS = Number(process.env.RUNBOOK_USERS ?? 300_000);

const sql = fs.readFileSync(
  path.join(__dirname, '../../prisma/migrations', TARGET, 'migration.sql'),
  'utf8',
);
const statements = sql
  .split(/;\s*\n/)
  .map((s) => s.replace(/^(\s*--.*\n)+/g, '').trim())
  .filter(Boolean);
const isIndex = (s) => /^CREATE (UNIQUE )?INDEX /.test(s);

async function seedLegacy(c) {
  await applyMigrations(c, { to: PRE });
  await c.query(
    `INSERT INTO "User" ("id","email","passwordHash","name","photo","updatedAt")
     SELECT 'u'||g, 'user'||g||'@x.com', 'h', 'Name '||g,
            CASE WHEN g % 3 = 0 THEN 'https://cdn.example/'||g END, now()
     FROM generate_series(1, $1) g`,
    [USERS],
  );
  await c.query(
    `INSERT INTO "TransformationHistory"
       ("id","userId","type","sourceFormat","targetFormat","status","fileSize","durationMs","expiresAt")
     SELECT 'h'||g, 'u'||(g % ${USERS} + 1), 'IMAGE', 'png', 'jpeg', 'SUCCESS', 1, 1, now() + interval '1 day'
     FROM generate_series(1, $1) g`,
    [USERS],
  );
}

const schemaOf = async (c) => ({
  indexes: (
    await c.query(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY 1`,
    )
  ).rows,
  columns: (
    await c.query(
      `SELECT table_name, column_name, data_type FROM information_schema.columns
       WHERE table_schema='public' ORDER BY 1,2`,
    )
  ).rows,
});

test('the runbook splits the migration into transactional DDL plus indexes', () => {
  assert.ok(statements.some(isIndex));
  assert.ok(statements.some((s) => /RENAME COLUMN/.test(s)));
  assert.ok(statements.some((s) => /^CREATE EXTENSION/.test(s)));
});

test(`normal and online paths end in the same schema (${USERS} users + history rows)`, async () => {
  const a = await createScratchDb();
  const b = await createScratchDb();
  try {
    await seedLegacy(a.client);
    await seedLegacy(b.client);

    // 1. What `prisma migrate deploy` does: one script.
    const t0 = Date.now();
    await a.client.query(sql);
    const plainMs = Date.now() - t0;

    // 2. Online path: everything except indexes (short locks), then indexes
    //    one by one, each outside a transaction.
    const t1 = Date.now();
    await b.client.query(
      statements.filter((s) => !isIndex(s)).join(';\n') + ';',
    );
    const ddlMs = Date.now() - t1;
    for (const s of statements.filter(isIndex)) {
      await b.client.query(
        s.replace(/^CREATE (UNIQUE )?INDEX /, 'CREATE $1INDEX CONCURRENTLY '),
      );
    }
    console.log(
      `# plain migration ${plainMs}ms; online path DDL ${ddlMs}ms + concurrent indexes ${Date.now() - t1 - ddlMs}ms`,
    );

    assert.deepEqual(await schemaOf(b.client), await schemaOf(a.client));
    for (const c of [a.client, b.client]) {
      const r = await c.query(
        `SELECT count(*)::int AS n, count("photoKey")::int AS photos,
                count("displayName")::int AS names FROM "User"`,
      );
      assert.equal(r.rows[0].n, USERS);
      assert.equal(r.rows[0].photos, 0, 'legacy photo URLs are discarded');
      assert.equal(r.rows[0].names, USERS, 'names survive the rename');
      const bad = await c.query(
        `SELECT count(*)::int AS n FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
         WHERE NOT i.indisvalid`,
      );
      assert.equal(bad.rows[0].n, 0, 'no INVALID index left behind');
    }
  } finally {
    await a.drop();
    await b.drop();
  }
});

test('an interrupted CONCURRENTLY build leaves an INVALID index; DROP INDEX CONCURRENTLY and retry fixes it', async () => {
  const db = await createScratchDb();
  try {
    await db.client.query(`CREATE TABLE t(id int, v text)`);
    await db.client.query(
      `INSERT INTO t SELECT g, 'x' FROM generate_series(1,10) g`,
    );
    await db.client.query(`INSERT INTO t VALUES (1,'dup')`);
    await assert.rejects(
      db.client.query(`CREATE UNIQUE INDEX CONCURRENTLY t_id ON t(id)`),
    );
    const invalid = await db.client.query(
      `SELECT indexrelid::regclass::text AS i FROM pg_index WHERE NOT indisvalid`,
    );
    assert.deepEqual(
      invalid.rows.map((r) => r.i),
      ['t_id'],
    );
    await db.client.query(`DROP INDEX CONCURRENTLY t_id`);
    await db.client.query(`DELETE FROM t WHERE v='dup'`);
    await db.client.query(`CREATE UNIQUE INDEX CONCURRENTLY t_id ON t(id)`);
  } finally {
    await db.drop();
  }
});
