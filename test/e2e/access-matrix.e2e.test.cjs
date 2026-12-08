'use strict';
/**
 * Access-control matrix over every route the booted app registers (found via
 * Nest's DiscoveryService, so a new route is covered automatically and an
 * unprotected one fails here unless it is added to PUBLIC on purpose).
 */
const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, registerUser } = require('./helpers.cjs');

const UUID = '00000000-0000-4000-8000-000000000001';
const VERBS = [
  'GET',
  'POST',
  'PUT',
  'DELETE',
  'PATCH',
  'ALL',
  'OPTIONS',
  'HEAD',
];

// Deliberately reachable without a session. Everything else must answer 401.
const PUBLIC = new Set([
  'GET /health',
  'POST /auth/register',
  'POST /auth/register/confirm',
  'GET /auth/register/confirm',
  'POST /auth/login',
  'POST /auth/login/confirm',
  'GET /auth/login/confirm',
  'POST /auth/refresh',
  'POST /auth/logout',
  // Email-link landing pages and capability URLs (token in the link/jobId).
  'GET /users/:userId/email-change/confirm',
  'GET /users/:userId/delete/confirm',
  'GET /users/:userId/deletion-status/:jobId',
]);

function discover(app) {
  const { DiscoveryService } = require('@nestjs/core');
  const {
    PATH_METADATA,
    METHOD_METADATA,
  } = require('@nestjs/common/constants');
  const out = [];
  for (const w of app.get(DiscoveryService).getControllers()) {
    const c = w.metatype;
    if (!c) continue;
    const base = Reflect.getMetadata(PATH_METADATA, c);
    for (const name of Object.getOwnPropertyNames(c.prototype)) {
      const h = c.prototype[name];
      if (typeof h !== 'function') continue;
      const verb = Reflect.getMetadata(METHOD_METADATA, h);
      if (verb === undefined) continue;
      const sub = Reflect.getMetadata(PATH_METADATA, h);
      const path =
        `/${base}/${sub}`.replace(/\/+/g, '/').replace(/\/$/, '') || '/';
      out.push({
        method: VERBS[verb],
        path,
        permission:
          Reflect.getMetadata('permission', h) ??
          Reflect.getMetadata('permission', c),
      });
    }
  }
  return out;
}

describe('access-control matrix (booted app)', () => {
  let ctx;
  let routes;
  let user;
  const url = (r) => r.path.replace(/:\w+/g, UUID);

  before(async () => {
    ctx = await startApp();
    routes = discover(ctx.app);
    user = await registerUser(ctx.fastify, 'matrix');
  });
  after(async () => ctx?.app.close());

  it('discovers the application routes', () => {
    assert.ok(routes.length >= 40, `only ${routes.length} routes found`);
    for (const p of PUBLIC) {
      assert.ok(
        routes.some((r) => `${r.method} ${r.path}` === p),
        `PUBLIC lists a route that does not exist: ${p}`,
      );
    }
  });

  it('every non-public route answers 401 to an anonymous caller', async () => {
    const failures = [];
    for (const r of routes) {
      if (PUBLIC.has(`${r.method} ${r.path}`)) continue;
      const res = await ctx.fastify.inject({
        method: r.method,
        url: url(r),
        headers: { origin: 'http://localhost:4200' },
      });
      if (res.statusCode !== 401)
        failures.push(`${r.method} ${r.path} -> ${res.statusCode}`);
    }
    assert.deepEqual(failures, []);
  });

  it('routes behind rbac@manage / users@list / *_any answer 403 to an ordinary user', async () => {
    const admin = routes.filter(
      (r) =>
        r.permission && /^(rbac@manage|users@list|.*_any)$/.test(r.permission),
    );
    assert.ok(admin.length >= 17, `only ${admin.length} admin routes`);
    const failures = [];
    for (const r of admin) {
      const res = await user.c[r.method.toLowerCase()](url(r), { json: {} });
      if (res.status !== 403)
        failures.push(`${r.method} ${r.path} -> ${res.status}`);
    }
    assert.deepEqual(failures, []);
  });

  it('every state-changing route rejects a cookie-bearing cross-origin request with 403', async () => {
    const cookie = [...user.c.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const failures = [];
    for (const r of routes) {
      if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method)) continue;
      for (const origin of ['https://evil.example', undefined]) {
        const res = await ctx.fastify.inject({
          method: r.method,
          url: url(r, user.id),
          headers: { cookie, ...(origin ? { origin } : {}) },
        });
        if (res.statusCode !== 403)
          failures.push(
            `${r.method} ${r.path} origin=${origin} -> ${res.statusCode}`,
          );
      }
    }
    assert.deepEqual(failures, []);
  });
});
