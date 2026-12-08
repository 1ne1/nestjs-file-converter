'use strict';
/**
 * Dependency failure modes against the real app: S3 (via a fault proxy in
 * front of MinIO) and SMTP (scriptable fake). Every call must return or fail
 * within a bound; nothing may hang.
 */
process.env.E2E_ADMIN_URL =
  process.env.DATABASE_URL ??
  'postgresql://postgres:postgres@localhost:5432/postgres';
const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { startFaultProxy, startFakeSmtp } = require('./fault-injection.cjs');
const { createScratchDb, applyMigrations } = require('./migration-harness.cjs');
const {
  dist,
  freshModules,
  multipart,
  stopSchedulers,
} = require('./helpers.cjs');

const minio = new URL(process.env.STORAGE_ENDPOINT ?? 'http://localhost:9000');
const timed = async (p) => {
  const t = Date.now();
  const r = await p.then(
    (v) => ({ v }),
    (e) => ({ e }),
  );
  return { ...r, ms: Date.now() - t };
};

describe('dependency faults (real app, fault proxy, fake SMTP)', () => {
  let ctx, proxy, smtp, db, helpers, storage, saver;

  before(async () => {
    proxy = await startFaultProxy({
      host: minio.hostname,
      port: Number(minio.port || 9000),
    });
    smtp = await startFakeSmtp();
    db = await createScratchDb();
    await applyMigrations(db.client);
    await db.client.end();
    Object.assign(process.env, {
      DATABASE_URL: db.url,
      STORAGE_ENDPOINT: proxy.url,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(smtp.port),
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'true',
      STORAGE_REQUEST_TIMEOUT_MS: '1500',
      SMTP_TIMEOUT_MS: '1500',
    });
    freshModules();
    helpers = require('./helpers.cjs');
    ctx = await helpers.startApp();
    stopSchedulers(ctx.app);
    storage = ctx.app.get(dist('core/storage/storage.service').StorageService);
    saver = ctx.app.get(
      dist('modules/transformation-history/transformation-save.service')
        .TransformationSaveService,
    );
  });
  after(async () => {
    await ctx?.app.close();
    await proxy?.close();
    await smtp?.close();
    const { Client } = require('pg');
    const a = new Client({ connectionString: process.env.E2E_ADMIN_URL });
    await a.connect();
    await a.query(`DROP DATABASE IF EXISTS ${db.name} WITH (FORCE)`);
    await a.end();
  });
  // Registration needs a confirmed mailbox in this app, so test users are
  // created directly and log in with a password.
  let n = 0;
  async function makeUser(label) {
    const email = `${label}-${Date.now()}-${n++}@example.com`;
    const argon2 = require('argon2');
    const role = await ctx.prisma.role.findUniqueOrThrow({
      where: { name: 'user' },
    });
    const user = await ctx.prisma.user.create({
      data: {
        email,
        passwordHash: await argon2.hash('correct-horse-battery-1'),
        roles: { create: { roleId: role.id } },
      },
    });
    const c = helpers.client(ctx.fastify);
    const res = await c.post('/auth/login', {
      json: { email, password: 'correct-horse-battery-1' },
    });
    assert.ok(
      res.status < 300,
      `login ${res.status} ${JSON.stringify(res.body)}`,
    );
    return { c, id: user.id };
  }
  const reset = () => {
    proxy.set('pass');
    smtp.set('ok');
  };

  describe('S3', () => {
    it('upload through a healthy proxy works (control)', async () => {
      reset();
      await storage.upload(
        'faults/control.txt',
        Buffer.from('x'),
        'text/plain',
      );
      await storage.delete('faults/control.txt');
    });
    for (const mode of ['refuse', 'stall', 'cut']) {
      it(`upload fails fast (<8s) when the store ${mode}s`, async () => {
        reset();
        proxy.set(mode, { cutAfter: 200 });
        const r = await timed(
          storage.upload(
            `faults/${mode}.bin`,
            Buffer.alloc(64 * 1024, 1),
            'application/octet-stream',
          ),
        );
        reset();
        assert.ok(r.e, 'rejected');
        assert.ok(r.ms < 8000, `took ${r.ms}ms`);
      });
    }
    it('a stalled store makes the save worker back the job off instead of hanging', async () => {
      reset();
      const { c, id } = await makeUser('f-save');
      const m = multipart('a.csv', 'a,b\n1,2\n', {
        targetFormat: 'json',
        save: 'true',
      });
      proxy.set('stall');
      const res = await c.post('/api/convert', {
        body: m.body,
        headers: m.headers,
      });
      assert.equal(res.status, 201, 'conversion itself does not depend on S3');
      const r = await timed(saver.processDue(1));
      reset();
      assert.ok(r.ms < 8000, `processDue took ${r.ms}ms`);
      const job = await ctx.prisma.transformationSaveJob.findFirst({
        where: { history: { userId: id } },
      });
      assert.equal(job.status, 'PENDING');
      assert.equal(job.attempts, 1);
      assert.ok(job.nextAttemptAt > new Date());
    });
    it('downloading history while the store is down answers 5xx quickly without leaking internals', async () => {
      reset();
      const { c, id } = await makeUser('f-dl');
      const row = await ctx.prisma.transformationHistory.create({
        data: {
          user: { connect: { id } },
          type: 'FILE',
          sourceFormat: 'csv',
          targetFormat: 'json',
          status: 'SUCCESS',
          fileSize: 1,
          durationMs: 1,
          fileId: `transformations/${id}/x.json`,
          fileContentType: 'application/json',
          saveState: 'SAVED',
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
      proxy.set('stall');
      const r = await timed(
        c.get(`/api/transformations/history/${row.id}/download`),
      );
      reset();
      assert.ok(r.v, 'a response arrived');
      assert.ok(r.ms < 8000, `took ${r.ms}ms`);
      assert.ok(r.v.status >= 500 && r.v.status < 600, `status ${r.v.status}`);
      assert.doesNotMatch(r.v.raw.toString(), /127\.0\.0\.1|ECONN|at \w+ \(/);
    });
  });

  describe('SMTP', () => {
    const register = (label) =>
      timed(
        ctx.fastify.inject({
          method: 'POST',
          url: '/auth/register',
          headers: {
            origin: 'http://localhost:4200',
            'content-type': 'application/json',
          },
          payload: JSON.stringify({
            email: `${label}-${Date.now()}@example.com`,
            password: 'correct-horse-battery-1',
          }),
        }),
      );
    it('sends the confirmation mail (control)', async () => {
      reset();
      const r = await register('smtp-ok');
      assert.ok(r.v.statusCode < 300, `status ${r.v.statusCode}`);
      assert.ok(smtp.state.mails.length >= 1);
    });
    it('a failed confirmation mail does not strand the address: the same registration succeeds once SMTP recovers', async () => {
      reset();
      const email = `retry-${Date.now()}@example.com`;
      const post = () =>
        ctx.fastify.inject({
          method: 'POST',
          url: '/auth/register',
          headers: {
            origin: 'http://localhost:4200',
            'content-type': 'application/json',
          },
          payload: JSON.stringify({
            email,
            password: 'correct-horse-battery-1',
          }),
        });
      smtp.set('temp');
      assert.ok((await post()).statusCode >= 500);
      reset();
      const again = await post();
      assert.ok(
        again.statusCode < 300,
        `retry got ${again.statusCode}: ${again.payload}`,
      );
    });

    for (const mode of ['stall', 'greet-stall', 'temp', 'perm', 'drop']) {
      it(`registration answers (<8s, 5xx, no internals) when SMTP is "${mode}"`, async () => {
        reset();
        smtp.set(mode);
        const r = await register(`smtp-${mode}`);
        reset();
        assert.ok(r.v, 'a response arrived');
        assert.ok(r.ms < 8000, `took ${r.ms}ms`);
        assert.ok(
          r.v.statusCode >= 500 && r.v.statusCode < 600,
          `status ${r.v.statusCode}`,
        );
        assert.doesNotMatch(r.v.payload, /127\.0\.0\.1|ECONN|smtp|at \w+ \(/i);
      });
    }
  });
});
