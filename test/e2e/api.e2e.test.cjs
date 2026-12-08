'use strict';
const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  client,
  loginAdmin,
  multipart,
  registerUser,
  startApp,
  dist,
} = require('./helpers.cjs');

describe('API (e2e, real Postgres + S3)', () => {
  let ctx;
  let fastify;
  let prisma;

  before(async () => {
    ctx = await startApp();
    fastify = ctx.fastify;
    prisma = ctx.prisma;
  });
  after(async () => {
    await ctx?.app.close();
  });

  describe('seed', () => {
    it('creates every catalog permission, the admin and user roles and the bootstrap admin', async () => {
      const { ADMIN_ROLE, DEFAULT_USER_ROLE, ALL_PERMISSION_CODES } = dist(
        'modules/rbac/permission-catalog',
      );
      const permissions = await prisma.permission.findMany({
        include: { actions: true },
      });
      const have = new Set(
        permissions.flatMap((p) =>
          p.actions.map((a) => `${p.name}@${a.action}`),
        ),
      );
      assert.ok(ALL_PERMISSION_CODES.length >= 13);
      for (const code of ALL_PERMISSION_CODES) {
        assert.ok(have.has(code), `missing permission ${code}`);
      }
      assert.ok(permissions.length > 0);
      const roles = await prisma.role.findMany();
      assert.ok(roles.some((r) => r.name === ADMIN_ROLE));
      assert.ok(roles.some((r) => r.name === DEFAULT_USER_ROLE));
      const admin = await prisma.user.findUnique({
        where: { email: process.env.BOOTSTRAP_ADMIN_EMAIL },
        include: { roles: { include: { role: true } } },
      });
      assert.ok(admin?.roles.some((r) => r.role.name === ADMIN_ROLE));
    });
  });

  describe('authentication (401)', () => {
    it('serves /health without credentials', async () => {
      const res = await client(fastify).get('/health');
      assert.equal(res.status, 200);
    });

    it('rejects anonymous access to protected routes', async () => {
      const c = client(fastify);
      for (const url of [
        '/auth/me',
        '/users/00000000-0000-4000-8000-000000000000',
        '/api/transformations/history',
        '/admin/rbac/roles',
      ]) {
        const res = await c.get(url);
        assert.equal(res.status, 401, url);
        assert.ok(res.body.code, `${url} has an error code`);
        assert.ok(res.body.traceId, `${url} has a traceId`);
      }
    });

    it('registers, returns a session and exposes only the safe profile', async () => {
      const { c, email, id } = await registerUser(fastify);
      const me = await c.get('/auth/me');
      assert.equal(me.status, 200);
      assert.equal(me.body.email, email);
      const profile = await c.get(`/users/${id}`);
      assert.equal(profile.status, 200);
      assert.equal(profile.body.passwordHash, undefined);
      assert.equal(profile.body.photoKey, undefined);
    });

    it('does not reveal whether an email exists on bad login', async () => {
      const { email } = await registerUser(fastify);
      const c = client(fastify);
      const wrongPassword = await c.post('/auth/login', {
        json: { email, password: 'wrong-password-123' },
      });
      const unknownUser = await c.post('/auth/login', {
        json: {
          email: 'nobody-here@example.com',
          password: 'wrong-password-123',
        },
      });
      assert.equal(wrongPassword.status, 401);
      assert.equal(unknownUser.status, 401);
      assert.equal(wrongPassword.body.message, unknownUser.body.message);
    });
  });

  describe('authorization (403) and IDOR', () => {
    it("forbids reading or modifying another user's profile", async () => {
      const alice = await registerUser(fastify, 'alice');
      const bob = await registerUser(fastify, 'bob');
      assert.equal((await alice.c.get(`/users/${bob.id}`)).status, 403);
      assert.equal(
        (
          await alice.c.patch(`/users/${bob.id}`, {
            json: { displayName: 'pwned' },
          })
        ).status,
        403,
      );
      assert.equal(
        (await alice.c.delete(`/users/${bob.id}/photo`)).status,
        403,
      );
    });

    it('forbids a regular user from the admin API', async () => {
      const { c } = await registerUser(fastify);
      assert.equal((await c.get('/admin/rbac/roles')).status, 403);
      assert.equal((await c.get('/admin/users')).status, 403);
    });

    it("forbids downloading someone else's history item and hides admin history routes", async () => {
      const alice = await registerUser(fastify, 'alice');
      const bob = await registerUser(fastify, 'bob');
      const row = await prisma.transformationHistory.create({
        data: {
          userId: bob.id,
          type: 'FILE',
          sourceFormat: 'csv',
          targetFormat: 'json',
          status: 'SUCCESS',
          fileSize: 1,
          durationMs: 1,
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
      const res = await alice.c.get(
        `/api/transformations/history/${row.id}/download`,
      );
      assert.equal(res.status, 403);
      assert.equal(
        (await alice.c.get(`/admin/users/${bob.id}/transformations/history`))
          .status,
        403,
      );
      const own = await alice.c.get('/api/transformations/history');
      assert.equal(own.status, 200);
      assert.equal(own.body.items.length, 0);
    });

    it('lets an admin read any user and any history', async () => {
      const { id } = await registerUser(fastify);
      const admin = await loginAdmin(fastify);
      assert.equal((await admin.c.get(`/users/${id}`)).status, 200);
      assert.equal((await admin.c.get('/admin/rbac/roles')).status, 200);
      assert.equal(
        (await admin.c.get(`/admin/users/${id}/transformations/history`))
          .status,
        200,
      );
    });
  });

  describe('conflicts (409)', () => {
    it('rejects registering an email twice (case-insensitively)', async () => {
      const { email } = await registerUser(fastify);
      const res = await client(fastify).post('/auth/register', {
        json: {
          email: email.toUpperCase(),
          password: 'correct-horse-battery-1',
        },
      });
      assert.equal(res.status, 409);
    });

    it('refuses to remove the last administrator', async () => {
      const admin = await loginAdmin(fastify);
      const roles = await admin.c.get('/admin/rbac/roles');
      const adminRole = roles.body.find((r) => r.name === 'admin');
      assert.ok(adminRole);
      // Leave the bootstrap admin as the only administrator.
      await prisma.userRole.deleteMany({
        where: { roleId: adminRole.id, userId: { not: admin.id } },
      });
      const res = await admin.c.delete(
        `/admin/rbac/users/${admin.id}/roles/${adminRole.id}`,
      );
      assert.equal(res.status, 409);
      assert.equal(res.body.code, 'last_admin');
    });
  });

  describe('uploads (413 / 415 / 400)', () => {
    it('rejects an unsupported extension with 415', async () => {
      const { c } = await registerUser(fastify);
      const m = multipart('data.exe', 'MZ...', { targetFormat: 'json' });
      const res = await c.post('/api/convert', {
        body: m.body,
        headers: m.headers,
      });
      assert.equal(res.status, 415);
    });

    it('rejects a file over the per-format limit with 413 without converting it', async () => {
      const { c } = await registerUser(fastify);
      const big = 'a,b\n' + '1,2\n'.repeat(1000); // > 2048 bytes
      const m = multipart('big.csv', big, { targetFormat: 'json' });
      const res = await c.post('/api/convert', {
        body: m.body,
        headers: m.headers,
      });
      assert.equal(res.status, 413);
    });

    it('converts a small CSV to JSON and records history', async () => {
      const { c } = await registerUser(fastify);
      const m = multipart('ok.csv', 'a,b\n1,2\n', { targetFormat: 'json' });
      const res = await c.post('/api/convert', {
        body: m.body,
        headers: m.headers,
      });
      assert.equal(res.status, 201);
      assert.deepEqual(JSON.parse(res.raw.toString()), [{ a: '1', b: '2' }]);
      const history = await c.get('/api/transformations/history');
      assert.equal(history.body.items.length, 1);
      assert.equal(history.body.items[0].status, 'SUCCESS');
    });

    it('rejects an SVG with an external reference with 400', async () => {
      const { c } = await registerUser(fastify);
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg"><use href="http://evil.example/x.svg#a"/></svg>';
      const m = multipart('x.svg', svg, { targetFormat: 'png' });
      const res = await c.post('/api/images/convert', {
        body: m.body,
        headers: m.headers,
      });
      assert.equal(res.status, 400);
    });

    it('rejects an image whose content does not match its extension with 400', async () => {
      const { c } = await registerUser(fastify);
      const m = multipart('fake.png', 'definitely not a png', {
        targetFormat: 'jpeg',
      });
      const res = await c.post('/api/images/convert', {
        body: m.body,
        headers: m.headers,
      });
      assert.equal(res.status, 400);
    });
  });

  describe('request hardening', () => {
    it('rejects cross-site state changes that carry cookies (CSRF)', async () => {
      const { c, id } = await registerUser(fastify);
      const res = await c.patch(`/users/${id}`, {
        json: { displayName: 'x' },
        origin: 'https://evil.example',
      });
      assert.equal(res.status, 403);
      const noOrigin = await c.patch(`/users/${id}`, {
        json: { displayName: 'x' },
        origin: null,
      });
      assert.equal(noOrigin.status, 403);
      const ok = await c.patch(`/users/${id}`, {
        json: { displayName: 'fine' },
      });
      assert.equal(ok.status, 200);
    });

    it('does not change state on GET magic-link confirmations', async () => {
      const c = client(fastify);
      const res = await c.get(
        '/auth/login/confirm?challengeId=00000000-0000-4000-8000-000000000000&token=abc',
      );
      assert.equal(res.status, 200);
      assert.match(res.headers['content-type'], /text\/html/);
      assert.ok(res.headers['content-security-policy']);
      assert.equal(c.jar.size, 0, 'no session cookie issued by a GET');
    });

    it('rejects a forged pagination cursor with 400', async () => {
      const admin = await loginAdmin(fastify);
      const res = await admin.c.get('/admin/users?cursor=forged.cursor');
      assert.equal(res.status, 400);
    });

    it('never leaks internals in error bodies', async () => {
      const { c } = await registerUser(fastify);
      const res = await c.get('/users/not-a-uuid');
      assert.equal(res.status, 400);
      for (const key of ['code', 'message', 'statusCode', 'traceId']) {
        assert.ok(key in res.body, `error body has ${key}`);
      }
      assert.doesNotMatch(
        JSON.stringify(res.body),
        /prisma|stack|node_modules/i,
      );
    });
  });
});
