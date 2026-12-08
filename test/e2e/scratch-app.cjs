'use strict';
/**
 * Boots the real app against a fresh, fully migrated scratch database so a
 * test may change global state (admins, throttle limits, jobs) without
 * touching the shared e2e database or other test files.
 */
const { createScratchDb, applyMigrations } = require('./migration-harness.cjs');

async function startScratchApp(options = {}) {
  const db = await createScratchDb();
  await applyMigrations(db.client);
  await db.client.end();
  process.env.DATABASE_URL = db.url;
  const helpers = require('./helpers.cjs');
  const ctx = await helpers.startApp(options);
  return {
    ...ctx,
    helpers,
    dbUrl: db.url,
    async close() {
      await ctx.app.close();
      const { Client } = require('pg');
      const admin = new Client({ connectionString: process.env.E2E_ADMIN_URL });
      await admin.connect();
      await admin.query(`DROP DATABASE IF EXISTS ${db.name} WITH (FORCE)`);
      await admin.end();
    },
  };
}

module.exports = { startScratchApp };
