'use strict';
/**
 * Applies the real prisma/migrations/*.sql files, in order, to throw-away
 * databases so migrations can be exercised against legacy-shaped data. Each
 * migration.sql is sent as one script, which is also how Prisma runs it.
 */
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { Client } = require('pg');

const MIGRATIONS = path.join(__dirname, '../../prisma/migrations');
const adminUrl = () =>
  process.env.DATABASE_URL ??
  'postgresql://postgres:postgres@localhost:5432/postgres';

function migrationNames() {
  return fs
    .readdirSync(MIGRATIONS, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

async function createScratchDb() {
  const name = `scratch_${randomBytes(6).toString('hex')}`;
  const admin = new Client({ connectionString: adminUrl() });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(adminUrl());
  url.pathname = `/${name}`;
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  return {
    name,
    url: url.toString(),
    client,
    async drop() {
      await client.end();
      const a = new Client({ connectionString: adminUrl() });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}

/** Applies migrations with `from <= name <= to` (inclusive bounds, both optional) in name order. */
async function applyMigrations(client, { from, to, only } = {}) {
  for (const name of migrationNames()) {
    if (from && name < from) continue;
    if (to && name > to) continue;
    if (only && !only.includes(name)) continue;
    const sql = fs.readFileSync(
      path.join(MIGRATIONS, name, 'migration.sql'),
      'utf8',
    );
    try {
      await client.query(sql);
    } catch (error) {
      error.migration = name;
      throw error;
    }
  }
}

module.exports = { createScratchDb, applyMigrations, migrationNames };
