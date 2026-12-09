'use strict';
/**
 * Boots the real application (compiled in dist/) against a real PostgreSQL
 * and S3-compatible store and drives it with Fastify's in-process `inject`.
 * Prisma's WASM runtime uses dynamic import(), which Jest's VM cannot run,
 * so e2e uses node:test over the build output instead.
 *
 * Defaults match the CI services; override any of them from the environment.
 */
const defaults = {
  PORT: '3099',
  NODE_ENV: 'development',
  COOKIE_SECRET: 'e2e-cookie-secret-at-least-32-characters',
  JWT_ACCESS_SECRET: 'e2e-access-secret-at-least-32-characters',
  JWT_REFRESH_SECRET: 'e2e-refresh-secret-at-least-32-characters',
  CORS_ALLOWED_ORIGINS: 'http://localhost:4200',
  APP_BASE_URL: 'http://localhost:3099',
  DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/postgres',
  STORAGE_ENDPOINT: 'http://localhost:9000',
  STORAGE_REGION: 'us-east-1',
  STORAGE_BUCKET: 'e2e',
  STORAGE_ACCESS_KEY_ID: 'minioadmin',
  STORAGE_SECRET_ACCESS_KEY: 'minioadmin123',
  STORAGE_FORCE_PATH_STYLE: 'true',
  SMTP_HOST: 'localhost',
  SMTP_PORT: '1025',
  SMTP_FROM: 'noreply@example.com',
  // Throttling is exercised separately; do not let the suite trip it.
  THROTTLE_GLOBAL_LIMIT: '100000',
  SENSITIVE_THROTTLE_LIMIT: '100000',
  LOG_LEVEL: 'silent',
  CONVERT_MAX_SIZE_CSV_BYTES: '2048',
  BOOTSTRAP_ADMIN_EMAIL: 'admin@example.com',
  BOOTSTRAP_ADMIN_PASSWORD: 'admin-password-123',
};
for (const [key, value] of Object.entries(defaults)) {
  process.env[key] ??= value;
}

const path = require('node:path');
const dist = (p) => require(path.join(__dirname, '../../dist/src', p));

const ORIGIN = 'http://localhost:4200';

async function startApp({ overrideModule } = {}) {
  require('reflect-metadata');
  const { Test } = require('@nestjs/testing');
  const { AppModule } = dist('core/app/app.module');
  const { configureApp } = dist('core/app/configure-app');
  const { PrismaService } = dist('core/database/prisma.service');
  const { PrismaClient } = dist('generated/prisma/client');
  const { seedRbac } = dist('modules/rbac/rbac-seed');
  const { PrismaPg } = require('@prisma/adapter-pg');

  // Seed first: the RBAC policy snapshot is loaded when the app initialises,
  // and an empty policy fails closed.
  const seeder = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
  });
  try {
    await seedRbac(seeder, {
      bootstrapAdminEmail: process.env.BOOTSTRAP_ADMIN_EMAIL,
      bootstrapAdminPassword: process.env.BOOTSTRAP_ADMIN_PASSWORD,
    });
  } finally {
    await seeder.$disconnect();
  }

  let builder = Test.createTestingModule({ imports: [AppModule] });
  if (overrideModule) builder = overrideModule(builder) ?? builder;
  const moduleRef = await builder.compile();
  const { createFastifyAdapter } = dist('core/http/create-adapter');
  const app = moduleRef.createNestApplication(createFastifyAdapter());
  await configureApp(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  const prisma = app.get(PrismaService);

  return { app, prisma, fastify: app.getHttpAdapter().getInstance() };
}

/** A tiny cookie-jar client over fastify.inject. */
function client(fastify) {
  const jar = new Map();
  const cookieHeader = () =>
    [...jar].map(([k, v]) => `${k}=${v}`).join('; ') || undefined;

  async function request(
    method,
    url,
    { json, headers = {}, body, origin = ORIGIN } = {},
  ) {
    const h = { ...headers };
    const cookie = cookieHeader();
    if (cookie) h.cookie = cookie;
    if (origin && method !== 'GET') h.origin = origin;
    let payload = body;
    if (json !== undefined) {
      payload = JSON.stringify(json);
      h['content-type'] = 'application/json';
    }
    const res = await fastify.inject({ method, url, headers: h, payload });
    for (const c of res.cookies) {
      if (c.value === '' || c.maxAge === 0) jar.delete(c.name);
      else jar.set(c.name, c.value);
    }
    let parsed;
    try {
      parsed = res.json();
    } catch {
      parsed = undefined;
    }
    return {
      status: res.statusCode,
      headers: res.headers,
      body: parsed,
      raw: res.rawPayload,
    };
  }

  return {
    jar,
    get: (url, opts) => request('GET', url, opts),
    post: (url, opts) => request('POST', url, opts),
    put: (url, opts) => request('PUT', url, opts),
    patch: (url, opts) => request('PATCH', url, opts),
    delete: (url, opts) => request('DELETE', url, opts),
  };
}

function multipart(filename, content, fields = {}) {
  const boundary = '----e2eboundary' + Math.random().toString(16).slice(2);
  const parts = [
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    ),
    Buffer.isBuffer(content) ? content : Buffer.from(content),
    Buffer.from('\r\n'),
  ];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      ),
    );
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    body: Buffer.concat(parts),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

let counter = 0;
async function registerUser(fastify, label = 'user') {
  const c = client(fastify);
  const email = `${label}-${Date.now()}-${counter++}@example.com`;
  const res = await c.post('/auth/register', {
    json: { email, password: 'correct-horse-battery-1' },
  });
  if (res.status !== 201)
    throw new Error(
      `register failed: ${res.status} ${JSON.stringify(res.body)}`,
    );
  return { c, email, id: res.body.id };
}

async function loginAdmin(fastify) {
  const c = client(fastify);
  const res = await c.post('/auth/login', {
    json: {
      email: process.env.BOOTSTRAP_ADMIN_EMAIL,
      password: process.env.BOOTSTRAP_ADMIN_PASSWORD,
    },
  });
  if (res.status !== 200 && res.status !== 201)
    throw new Error(`admin login failed: ${res.status}`);
  return { c, id: res.body.id };
}

/**
 * ConfigModule validates process.env once, when dist/ is first required. A test
 * that starts several apps with different env drops the cached build output
 * first so each app re-reads its configuration.
 */
function freshModules() {
  const root = path.join(__dirname, '../../dist') + path.sep;
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(root)) delete require.cache[key];
  }
}

/** Stops every @Interval/@Cron so tests drive the workers deterministically. */
function stopSchedulers(app) {
  const { SchedulerRegistry } = require('@nestjs/schedule');
  const registry = app.get(SchedulerRegistry);
  for (const name of registry.getIntervals()) registry.deleteInterval(name);
  for (const name of registry.getCronJobs().keys())
    registry.deleteCronJob(name);
}

module.exports = {
  freshModules,
  stopSchedulers,
  startApp,
  client,
  multipart,
  registerUser,
  loginAdmin,
  ORIGIN,
  dist,
};
