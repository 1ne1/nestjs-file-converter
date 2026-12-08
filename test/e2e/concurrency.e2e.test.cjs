'use strict';
/**
 * Concurrency on a real database: the last-administrator invariant under
 * parallel removals, and a deleted account's old credentials.
 */
process.env.E2E_ADMIN_URL =
  process.env.DATABASE_URL ??
  'postgresql://postgres:postgres@localhost:5432/postgres';
const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { startScratchApp } = require('./scratch-app.cjs');

describe('concurrency (scratch DB)', () => {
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

  const adminCount = () =>
    ctx.prisma.userRole.count({
      where: { role: { name: 'admin' }, user: { status: 'ACTIVE' } },
    });

  it('two administrators removing each other in parallel leave exactly one (5 rounds)', async () => {
    const adminRole = await ctx.prisma.role.findUniqueOrThrow({
      where: { name: 'admin' },
    });
    for (let round = 0; round < 5; round += 1) {
      await ctx.prisma.userRole.deleteMany({ where: { roleId: adminRole.id } });
      const a = await ctx.helpers.registerUser(ctx.fastify, `par-a${round}`);
      const b = await ctx.helpers.registerUser(ctx.fastify, `par-b${round}`);
      for (const u of [a, b])
        await ctx.prisma.userRole.create({
          data: { userId: u.id, roleId: adminRole.id },
        });
      assert.equal(await adminCount(), 2);

      const [r1, r2] = await Promise.all([
        a.c.delete(`/admin/rbac/users/${b.id}/roles/${adminRole.id}`),
        b.c.delete(`/admin/rbac/users/${a.id}/roles/${adminRole.id}`),
      ]);
      const codes = [r1.status, r2.status].sort();
      assert.equal(codes[1], 409, `round ${round}: ${codes}`);
      assert.ok(codes[0] < 300, `round ${round}: ${codes}`);
      assert.equal(await adminCount(), 1, `round ${round}`);
    }
  });

  it('two administrators confirming their own deletion in parallel: one succeeds, one gets 409', async () => {
    const adminRole = await ctx.prisma.role.findUniqueOrThrow({
      where: { name: 'admin' },
    });
    await ctx.prisma.userRole.deleteMany({ where: { roleId: adminRole.id } });
    const a = await ctx.helpers.registerUser(ctx.fastify, 'dpar-a');
    const b = await ctx.helpers.registerUser(ctx.fastify, 'dpar-b');
    for (const u of [a, b])
      await ctx.prisma.userRole.create({
        data: { userId: u.id, roleId: adminRole.id },
      });
    const prepared = [];
    for (const u of [a, b]) {
      const start = await u.c.delete(`/users/${u.id}`);
      assert.equal(start.status, 202, JSON.stringify(start.body));
      prepared.push({
        u,
        challengeId: start.body.challengeId,
        code: lastCode(),
      });
    }
    const results = await Promise.all(
      prepared.map(({ u, challengeId, code }) =>
        u.c.post(`/users/${u.id}/delete/confirm`, {
          json: { challengeId, code },
        }),
      ),
    );
    const codes = results.map((r) => r.status).sort();
    assert.deepEqual(
      codes,
      [202, 409],
      JSON.stringify(results.map((r) => r.body)),
    );
    assert.equal(await adminCount(), 1);
  });

  it('after deletion the old session and refresh cookies are rejected with 401', async () => {
    const { c, id } = await ctx.helpers.registerUser(ctx.fastify, 'ghost');
    const saved = new Map(c.jar);
    assert.ok(saved.has('access_token') && saved.has('refresh_token'));
    const start = await c.delete(`/users/${id}`);
    assert.equal(start.status, 202);
    const confirm = await c.post(`/users/${id}/delete/confirm`, {
      json: { challengeId: start.body.challengeId, code: lastCode() },
    });
    assert.equal(confirm.status, 202, JSON.stringify(confirm.body));

    const replay = () => {
      const r = ctx.helpers.client(ctx.fastify);
      for (const [k, v] of saved) r.jar.set(k, v);
      return r;
    };
    assert.equal((await replay().get('/auth/me')).status, 401);
    assert.equal(
      (await replay().post('/auth/refresh', { json: {} })).status,
      401,
    );
  });
});
