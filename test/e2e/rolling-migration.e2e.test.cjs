'use strict';
/**
 * docs/rolling-migration/*.sql: the expand/backfill/contract variant of
 * 20261207120000. While it runs, an "old" application (name/photo columns)
 * and a "new" one (displayName/photoKey) must both work against the same
 * database, see each other's writes, and the end state must equal the plain
 * `migrate deploy` schema.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createScratchDb, applyMigrations } = require('./migration-harness.cjs');

const PRE = '20261207110000_rbac_normalized_actions';
const DIR = path.join(__dirname, '../../docs/rolling-migration');

/** Splits on top-level semicolons, keeping $$ ... $$ bodies intact. */
function statements(file) {
  const sql = fs
    .readFileSync(path.join(DIR, file), 'utf8')
    .split('\n')
    .filter((l) => !/^\s*--/.test(l))
    .join('\n');
  const out = [];
  let cur = '';
  let inDollar = false;
  for (const line of sql.split('\n')) {
    cur += `${line}\n`;
    if ((line.match(/\$\$/g) ?? []).length % 2 === 1) inDollar = !inDollar;
    if (!inDollar && line.trimEnd().endsWith(';')) {
      out.push(cur.trim());
      cur = '';
    }
  }
  assert.equal(cur.trim(), '');
  return out;
}

const schemaOf = async (c) => ({
  indexes: (
    await c.query(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY 1`,
    )
  ).rows,
  columns: (
    await c.query(
      `SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema='public' ORDER BY 1,2`,
    )
  ).rows,
  constraints: (
    await c.query(
      `SELECT conname, contype FROM pg_constraint WHERE connamespace='public'::regnamespace ORDER BY 1`,
    )
  ).rows,
  enums: (
    await c.query(
      `SELECT t.typname, e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid ORDER BY 1, e.enumsortorder`,
    )
  ).rows,
});

test('old and new application versions both work through expand -> backfill -> contract, ending in the plain-migration schema', async () => {
  const rolling = await createScratchDb();
  const plain = await createScratchDb();
  const { Client } = require('pg');
  const extra = () => new Client({ connectionString: rolling.url });
  try {
    for (const db of [rolling, plain]) {
      await applyMigrations(db.client, { to: PRE });
      await db.client.query(
        `INSERT INTO "User" ("id","email","passwordHash","name","photo","updatedAt")
         SELECT 'u'||g, 'user'||g||'@x.com', 'h', 'Name '||g, CASE WHEN g % 3 = 0 THEN 'https://cdn/'||g END, now()
         FROM generate_series(1, 20000) g`,
      );
      await db.client.query(
        `INSERT INTO "User" ("id","email","passwordHash","status","updatedAt")
         VALUES ('dead','deleted-dead@deleted.local','h','DELETED',now())`,
      );
    }
    await applyMigrations(plain.client, {
      from: '20261207120000_users_profile_deletion_jobs',
    });

    const c = rolling.client;
    // --- expand (each statement alone; the enum value must commit first) ---
    for (const s of statements('1-expand.sql')) await c.query(s);

    // Old app (name/photo) and new app (displayName/photoKey) at the same time.
    const oldApp = extra();
    const newApp = extra();
    await oldApp.connect();
    await newApp.connect();
    let stop = false;
    const errors = [];
    let n = 0;
    const traffic = (name, fn) =>
      (async () => {
        while (!stop) {
          try {
            await fn(n++);
          } catch (e) {
            errors.push(`${name}: ${e.message}`);
          }
        }
      })();
    const oldLoop = traffic('old', async (i) => {
      const id = `old${i}`;
      await oldApp.query(
        `INSERT INTO "User" ("id","email","passwordHash","name","updatedAt") VALUES ($1,$2,'h',$3,now())`,
        [id, `${id}@x.com`, `Old ${i}`],
      );
      await oldApp.query(`UPDATE "User" SET "name" = $2 WHERE "id" = $1`, [
        id,
        `Old renamed ${i}`,
      ]);
      const r = await newApp.query(
        `SELECT "displayName" FROM "User" WHERE "id" = $1`,
        [id],
      );
      assert.equal(
        r.rows[0].displayName,
        `Old renamed ${i}`,
        'new app sees the old app write',
      );
    });
    const newLoop = traffic('new', async (i) => {
      const id = `new${i}`;
      await newApp.query(
        `INSERT INTO "User" ("id","email","passwordHash","displayName","updatedAt") VALUES ($1,$2,'h',$3,now())`,
        [id, `${id}@x.com`, `New ${i}`],
      );
      await newApp.query(
        `UPDATE "User" SET "displayName" = $2 WHERE "id" = $1`,
        [id, `New renamed ${i}`],
      );
      const r = await oldApp.query(
        `SELECT "name" FROM "User" WHERE "id" = $1`,
        [id],
      );
      assert.equal(
        r.rows[0].name,
        `New renamed ${i}`,
        'old app sees the new app write',
      );
    });

    // --- backfill + indexes while traffic runs ---
    const t0 = Date.now();
    for (const s of statements('2-backfill-and-indexes.sql')) {
      if (/^UPDATE "User"/.test(s)) {
        for (;;) {
          const r = await c.query(s);
          if (r.rowCount === 0) break;
        }
      } else await c.query(s);
    }
    const backfillMs = Date.now() - t0;
    await new Promise((r) => setTimeout(r, 300));

    // --- contract: after the old version is gone ---
    stop = true;
    await Promise.all([oldLoop, newLoop]);
    await oldApp.end();
    await newApp.end();
    assert.deepEqual(errors, [], 'no statement of either version failed');
    assert.ok(n > 20, `traffic actually ran (${n} iterations)`);
    for (const s of statements('3-contract.sql')) await c.query(s);
    console.log(
      `# backfill+indexes under traffic: ${backfillMs}ms, ${n} app iterations`,
    );

    // Data: every legacy name survived into displayName; photos were not carried.
    const stats = (
      await c.query(
        `SELECT count(*)::int AS n, count("displayName")::int AS names, count("photoKey")::int AS photos FROM "User" WHERE "id" LIKE 'u%'`,
      )
    ).rows[0];
    assert.equal(stats.photos, 0);
    assert.equal(
      (
        await c.query(
          `SELECT count(*)::int AS n FROM "User" WHERE "displayName" IS NULL AND "id" ~ '^u[0-9]'`,
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      (
        await c.query(
          `SELECT count(*)::int AS n FROM "User" WHERE "email" LIKE 'deleted-%@deleted.local'`,
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      (
        await c.query(
          `SELECT count(*)::int AS n FROM pg_index WHERE NOT indisvalid`,
        )
      ).rows[0].n,
      0,
    );

    // Later migrations apply on top, as in a normal deploy.
    await applyMigrations(c, {
      from: '20261207130000_transformation_save_outbox',
    });
    assert.deepEqual(await schemaOf(c), await schemaOf(plain.client));
  } finally {
    await rolling.drop();
    await plain.drop();
  }
});
