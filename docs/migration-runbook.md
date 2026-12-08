# Production migration runbook

Applies to `20261207120000_users_profile_deletion_jobs` and, as a pattern, to any
later migration that touches large tables. `npm run migrate:deploy` runs each
migration as **one script in one transaction**, which takes `ACCESS EXCLUSIVE`
locks (renames, `ALTER TYPE`) and `SHARE` locks (plain `CREATE INDEX` blocks
writes for the whole build). On a small database that is seconds; on a large one
it is an outage. The measurements below come from
`test/e2e/migration-runbook.e2e.test.cjs` (300k users + 300k history rows,
local Docker Postgres): plain migration ~5 s; online path ~1.7 s of DDL plus
~2.5 s of concurrent index builds. Re-run it with `RUNBOOK_USERS=<n>` to size
your own data.

## Requirements

- **PostgreSQL >= 13.** The migration uses `gen_random_uuid()` (built in from
  13; older servers need `pgcrypto`), and `ALTER TYPE ... ADD VALUE` inside a
  transaction block, which is only allowed from 12 and whose new value can't be
  used in the same transaction (the migration doesn't).
- **`pg_trgm`.** `CREATE EXTENSION IF NOT EXISTS pg_trgm` needs a role that may
  create extensions (superuser, or a trusted extension on PG >= 13 for the
  database owner). Managed services usually require enabling it first from the
  provider console. Without it the admin user search indexes can't be built.
- A role that owns the tables, and `statement_timeout` / `lock_timeout` you are
  prepared to live with (see "Safety rails").

## Before you start

1. Take a backup / snapshot. Rollback of this migration is restore, not DOWN SQL.
2. Stop or drain writers that touch `User`, or accept the lock waits described
   below. The old application version does **not** run against the new schema
   (`name` -> `displayName`, `photo` -> `photoKey`), so this release is not
   rolling-deploy safe without the expand/contract variant at the end.
3. Check for duplicate mixed-case emails: migration `20261207095900` fails with a
   readable list of offenders if any exist; resolve them first.

## Option A - plain deploy (small data, maintenance window)

```bash
npm run migrate:deploy
```

Expected cost is dominated by `UPDATE "User" SET "photoKey" = NULL` (rewrites
every row) and the index builds. Set a guard so a stuck lock fails fast instead
of queueing every request behind it:

```sql
ALTER ROLE migrator SET lock_timeout = '5s';
```

## Option B - online path (large tables)

Run the statements of `migration.sql` yourself, in this order, then tell Prisma
the migration is applied. The test above executes exactly this split and
asserts the final schema equals Option A's.

1. **Transactional DDL** (everything that is not `CREATE INDEX`): extension,
   enum, `ALTER TYPE`, `DROP INDEX`, the two `RENAME COLUMN`s, tombstone and
   challenge cleanups, the new tables and foreign keys. Each is a metadata
   change or touches few rows; run with `SET lock_timeout = '5s'` and retry on
   timeout.
2. **Avatar reset, batched.** Replace the unconditional
   `UPDATE "User" SET "photoKey" = NULL` by a restartable loop that only touches
   rows that need it, so unmodified rows are never rewritten:

   ```sql
   -- repeat until 0 rows are updated
   UPDATE "User" SET "photoKey" = NULL
   WHERE "id" IN (SELECT "id" FROM "User" WHERE "photoKey" IS NOT NULL LIMIT 10000);
   ```

   Legacy values are arbitrary client-supplied URLs, so they are discarded by
   design; new avatars are private storage keys.

3. **Indexes, one statement each, outside any transaction** (each as its own
   `psql -c`, never inside `BEGIN`; `CONCURRENTLY` is refused in a
   transaction block):

   ```sql
   CREATE INDEX CONCURRENTLY "User_createdAt_id_idx" ON "User"("createdAt", "id");
   CREATE INDEX CONCURRENTLY "User_email_trgm_idx" ON "User" USING GIN ("email" gin_trgm_ops);
   -- ...every CREATE INDEX in migration.sql, with CONCURRENTLY added
   ```

   If a build fails (deadlock, duplicate for a unique index, cancelled) it
   leaves an **INVALID** index behind: find it with
   `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;`, then
   `DROP INDEX CONCURRENTLY <name>` and run it again. Never leave INVALID
   indexes in place; they cost writes and are never used.

4. **Record the migration** so `migrate deploy` skips it:

   ```bash
   npx prisma migrate resolve --applied 20261207120000_users_profile_deletion_jobs
   npx prisma migrate deploy      # applies the later migrations
   npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code
   ```

   The last command must report no difference.

New migrations that add an index to a large table should ship the index as its
own migration folder containing only that statement (still one transaction under
`migrate deploy`, so for very large tables prefer step 3 plus `migrate resolve`).
Never edit a migration that has been applied anywhere; add a new one.

## Safety rails

- `lock_timeout` low (seconds), `statement_timeout` high only for the index
  builds. A migration that waits for a lock queues all later queries behind it.
- Watch `pg_stat_progress_create_index` during builds and
  `pg_stat_activity` for long transactions that block `CONCURRENTLY`.
- Disk: GIN trigram indexes on `email` and `displayName` need free space of
  roughly the size of the columns' data.

## Rolling deploy (no application downtime): expand / backfill / contract

`20261207120000` renames `User.name` -> `displayName` and `photo` -> `photoKey`. A plain `RENAME COLUMN` breaks the previous application version the instant it runs. The ready-made, tested alternative is in `docs/rolling-migration/`:

1. **`1-expand.sql`** (additive, no table rewrite): adds `displayName`/`photoKey`, the job tables and their foreign keys (`NOT VALID`), and a trigger that keeps `name` and `displayName` in step in both directions. Deploy the new application version now; old and new instances run side by side.
2. **`2-backfill-and-indexes.sql`**: batched backfill (repeat the `UPDATE` until it reports 0 rows), `VALIDATE CONSTRAINT`, then every index with `CREATE INDEX CONCURRENTLY`, each statement on its own outside a transaction.
3. **`3-contract.sql`**: only after the last old instance is gone: drop the trigger, drop `name`/`photo`, drop the superseded index, rewrite legacy tombstone emails.
4. Record it and apply the rest: `prisma migrate resolve --applied 20261207120000_users_profile_deletion_jobs`, then `prisma migrate deploy`.

`test/e2e/rolling-migration.e2e.test.cjs` runs exactly these files on a legacy-shaped database while an "old" and a "new" client write concurrently, asserts each sees the other's writes, no statement fails, no INVALID index remains, and the final schema equals the plain-migration schema. Legacy `photo` URLs are deliberately not copied to `photoKey`.

For any other rename use the same three steps: add the new column and sync trigger, switch readers and writers, then drop the old column in a later release.
