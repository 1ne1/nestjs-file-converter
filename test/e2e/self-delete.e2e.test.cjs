'use strict';
/**
 * #14: self-delete confirmation is atomic with the deletion, replayable, and a
 * 409 (last administrator) does not burn the challenge.
 */
process.env.E2E_ADMIN_URL =
  process.env.DATABASE_URL ??
  'postgresql://postgres:postgres@localhost:5432/postgres';
const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { startScratchApp } = require('./scratch-app.cjs');

describe('self-delete (scratch DB)', () => {
  let ctx;
  const mails = [];
  const lastCode = () => /code is (\d{6})/.exec(mails.at(-1).text)[1];

  before(async () => {
    ctx = await startScratchApp({
      overrideModule: (builder) => {
        const {
          MailService,
        } = require('../../dist/src/core/mail/mail.service');
        return builder.overrideProvider(MailService).useValue({
          sendMail: async (mail) => void mails.push(mail),
        });
      },
    });
  });
  after(async () => ctx?.close());

  const cookiesOf = (c) => new Map(c.jar);

  it('replays the original job after the 202 (lost response), even though the user is now DELETING', async () => {
    const { c, id } = await ctx.helpers.registerUser(ctx.fastify, 'selfdel');
    const start = await c.delete(`/users/${id}`);
    assert.equal(start.status, 202);
    const { challengeId } = start.body;
    const code = lastCode();
    const saved = cookiesOf(c);

    const body = { challengeId, code };
    const first = await c.post(`/users/${id}/delete/confirm`, {
      json: body,
      headers: { 'idempotency-key': 'key-1' },
    });
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.ok(first.body.jobId);

    // The client lost the response and still holds its cookies.
    const retry = ctx.helpers.client(ctx.fastify);
    const restore = () => {
      for (const [k, v] of saved) retry.jar.set(k, v);
    };
    for (const headers of [{ 'idempotency-key': 'key-1' }, {}]) {
      restore(); // each 202 clears the auth cookies again
      const replay = await retry.post(`/users/${id}/delete/confirm`, {
        json: body,
        headers,
      });
      assert.equal(replay.status, 202, JSON.stringify(replay.body));
      assert.equal(replay.body.jobId, first.body.jobId);
    }

    // A wrong code never reveals the job.
    restore();
    const wrong = await retry.post(`/users/${id}/delete/confirm`, {
      json: { challengeId, code: '000000' === code ? '111111' : '000000' },
    });
    assert.equal(wrong.status, 400);

    // The user can also read its own status while DELETING.
    restore();
    const status = await retry.get(`/users/${id}/deletion-status`);
    assert.equal(status.status, 200);
    assert.equal(status.body.jobId, first.body.jobId);
  });

  it('a last_admin 409 does not burn the challenge; it succeeds once another admin exists', async () => {
    const admin = await ctx.helpers.loginAdmin(ctx.fastify);
    const start = await admin.c.delete(`/users/${admin.id}`);
    assert.equal(start.status, 202);
    const { challengeId } = start.body;
    const code = lastCode();

    const blocked = await admin.c.post(`/users/${admin.id}/delete/confirm`, {
      json: { challengeId, code },
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, 'last_admin');

    const challenge = await ctx.prisma.emailChallenge.findUnique({
      where: { id: challengeId },
    });
    assert.equal(
      challenge.consumedAt,
      null,
      'the 409 must not consume the challenge',
    );
    const stillActive = await ctx.prisma.user.findUnique({
      where: { id: admin.id },
    });
    assert.equal(stillActive.status, 'ACTIVE');

    // Promote a second administrator, then retry with the same code.
    const other = await ctx.helpers.registerUser(ctx.fastify, 'secondadmin');
    const adminRole = await ctx.prisma.role.findUnique({
      where: { name: 'admin' },
    });
    await ctx.prisma.userRole.create({
      data: { userId: other.id, roleId: adminRole.id },
    });

    const ok = await admin.c.post(`/users/${admin.id}/delete/confirm`, {
      json: { challengeId, code },
    });
    assert.equal(ok.status, 202, JSON.stringify(ok.body));
    const consumed = await ctx.prisma.emailChallenge.findUnique({
      where: { id: challengeId },
    });
    assert.ok(consumed.consumedAt);
    assert.equal(consumed.metadata.deletionJobId, ok.body.jobId);
  });
});
