'use strict';
/**
 * Phase 5: races that only exist against a real database. Another session
 * holds an uncommitted status flip (what a deletion request does) while the
 * code under test runs, so the outcome depends on the row lock, not on a
 * check made earlier.
 */
process.env.E2E_ADMIN_URL =
  process.env.DATABASE_URL ??
  'postgresql://postgres:postgres@localhost:5432/postgres';
const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { startScratchApp } = require('./scratch-app.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('status-flip races (scratch DB)', () => {
  let ctx;
  let other;
  let users;
  let history;

  before(async () => {
    ctx = await startScratchApp();
    other = new Client({ connectionString: ctx.dbUrl });
    await other.connect();
    users = ctx.app.get(
      require('../../dist/src/modules/users/users.service').UsersService,
    );
    history = ctx.app.get(
      require('../../dist/src/modules/transformation-history/transformation-history.service')
        .TransformationHistoryService,
    );
  });
  after(async () => {
    await other?.end();
    await ctx?.close();
  });

  const settled = (p) => {
    const state = { done: false };
    state.p = p.then(
      (v) => ((state.done = true), { v }),
      (e) => ((state.done = true), { e }),
    );
    return state;
  };
  const flip = async (id, status) => {
    await other.query('BEGIN');
    await other.query(`UPDATE "User" SET "status" = $2 WHERE "id" = $1`, [
      id,
      status,
    ]);
  };
  const record = (userId) =>
    history.record({
      userId,
      type: 'IMAGE',
      sourceFormat: 'png',
      targetFormat: 'jpeg',
      status: 'SUCCESS',
      fileSize: 1,
      durationMs: 1,
    });
  const rows = async (id) =>
    (
      await other.query(
        `SELECT count(*)::int AS n FROM "TransformationHistory" WHERE "userId" = $1`,
        [id],
      )
    ).rows[0].n;

  it('an admin PATCH that overtakes a deletion does not write over the tombstone', async () => {
    const { id } = await ctx.helpers.registerUser(ctx.fastify, 'race-patch');
    await flip(id, 'DELETING');
    const upd = settled(users.update(id, { displayName: 'Overwritten' }));
    await sleep(300);
    assert.equal(upd.done, false, 'the update waits for the row lock');
    await other.query('COMMIT');
    const res = await upd.p;
    assert.ok(res.e, 'rejected');
    assert.equal(res.e.getStatus(), 409);
    const row = (
      await other.query(
        `SELECT "displayName", "status"::text AS s FROM "User" WHERE "id" = $1`,
        [id],
      )
    ).rows[0];
    assert.notEqual(row.displayName, 'Overwritten');
    assert.equal(row.s, 'DELETING');
  });

  it('PATCH still works for an ordinary active user', async () => {
    const { id } = await ctx.helpers.registerUser(ctx.fastify, 'race-ok');
    const u = await users.update(id, { displayName: 'Fine' });
    assert.equal(u.displayName, 'Fine');
  });

  it('a history row is not inserted behind a deletion that is still committing', async () => {
    const { id } = await ctx.helpers.registerUser(ctx.fastify, 'race-hist');
    await flip(id, 'DELETING');
    const rec = settled(record(id));
    await sleep(300);
    assert.equal(rec.done, false, 'record waits for the status flip');
    await other.query('COMMIT');
    await rec.p;
    assert.equal(await rows(id), 0);
  });

  it('a history row is inserted for an active user, and a rolled-back flip does not suppress it', async () => {
    const { id } = await ctx.helpers.registerUser(ctx.fastify, 'race-hist2');
    await record(id);
    assert.equal(await rows(id), 1);
    await flip(id, 'DELETING');
    const rec = settled(record(id));
    await sleep(200);
    await other.query('ROLLBACK');
    await rec.p;
    assert.equal(await rows(id), 2);
  });
});
