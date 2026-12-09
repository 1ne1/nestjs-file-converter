'use strict';
/**
 * Mixed-workload load and soak driver. Starts the compiled server as a real
 * child process (own RSS, real sockets) on a throw-away database, drives it
 * with concurrent virtual users, samples memory / DB connections / health
 * latency, then waits for every background queue to drain and verifies the
 * invariants. Numbers come from one local machine: use them to compare runs
 * and to find leaks and stalls, not as capacity planning.
 *
 *   npm run build && DATABASE_URL=postgresql://postgres:postgres@localhost:5442/postgres \
 *     node test/load/load.cjs [--seconds 60] [--vus 24] [--out report.json]
 */
const { spawn, execFileSync } = require('node:child_process');
const path = require('node:path');
const sharp = require('sharp');
const { Client } = require('pg');
const {
  createScratchDb,
  applyMigrations,
} = require('../e2e/migration-harness.cjs');

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const SECONDS = Number(arg('seconds', 60));
const VUS = Number(arg('vus', 24));
const PORT = 3199;
const BASE = `http://127.0.0.1:${PORT}`;
const ORIGIN = 'http://localhost:4200';
const root = path.join(__dirname, '../..');

const pct = (a, p) =>
  a.length
    ? a.slice().sort((x, y) => x - y)[
        Math.min(a.length - 1, Math.floor((p / 100) * a.length))
      ]
    : 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function rssMb(pid) {
  try {
    const out = execFileSync(
      'tasklist',
      ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8' },
    );
    const m = /"([\d,. ]+) K"/.exec(out);
    return m ? Math.round(Number(m[1].replace(/[^\d]/g, '')) / 1024) : null;
  } catch {
    return null;
  }
}

async function main() {
  const db = await createScratchDb();
  await applyMigrations(db.client);
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    PORT: String(PORT),
    HOST: '127.0.0.1',
    DATABASE_URL: db.url,
    COOKIE_SECRET: 'load-cookie-secret-at-least-32-characters',
    JWT_ACCESS_SECRET: 'load-access-secret-at-least-32-characters',
    JWT_REFRESH_SECRET: 'load-refresh-secret-at-least-32-characters',
    CORS_ALLOWED_ORIGINS: ORIGIN,
    APP_BASE_URL: BASE,
    STORAGE_ENDPOINT: process.env.STORAGE_ENDPOINT ?? 'http://localhost:9000',
    STORAGE_REGION: 'us-east-1',
    STORAGE_BUCKET: 'load',
    STORAGE_ACCESS_KEY_ID: 'minioadmin',
    STORAGE_SECRET_ACCESS_KEY: 'minioadmin123',
    STORAGE_FORCE_PATH_STYLE: 'true',
    SMTP_HOST: 'localhost',
    SMTP_PORT: '1025',
    SMTP_FROM: 'noreply@example.com',
    THROTTLE_GLOBAL_LIMIT: '1000000',
    SENSITIVE_THROTTLE_LIMIT: '1000000',
    LOG_LEVEL: 'warn',
    BOOTSTRAP_ADMIN_EMAIL: 'admin@example.com',
    BOOTSTRAP_ADMIN_PASSWORD: 'admin-password-123',
  };
  execFileSync('node', ['dist/src/seed.js'], {
    cwd: root,
    env,
    stdio: 'inherit',
  });
  const logs = [];
  const server = spawn('node', ['dist/src/main.js'], { cwd: root, env });
  server.stdout.on('data', (d) => logs.push(String(d)));
  server.stderr.on('data', (d) => logs.push(String(d)));
  let exited = null;
  server.on('exit', (c) => (exited = c));
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${BASE}/health`)).ok) break;
    } catch {}
    await sleep(300);
    if (exited !== null)
      throw new Error(`server exited early: ${logs.join('').slice(-800)}`);
  }

  // ---- virtual users -------------------------------------------------------
  const csv = Buffer.from(
    'a,b,c\n' +
      Array.from({ length: 500 }, (_, i) => `${i},x${i},${i * 2}`).join('\n') +
      '\n',
  );
  const png = await sharp({
    create: { width: 400, height: 300, channels: 3, background: '#3366aa' },
  })
    .png()
    .toBuffer();
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="120"><rect width="200" height="120" fill="#c33"/><circle cx="60" cy="60" r="40" fill="#fc3"/></svg>',
  );

  const stats = new Map();
  const record = (op, ms, status) => {
    const s = stats.get(op) ?? { lat: [], codes: {} };
    s.lat.push(ms);
    s.codes[status] = (s.codes[status] ?? 0) + 1;
    stats.set(op, s);
  };

  class User {
    constructor(i) {
      this.jar = new Map();
      this.email = `load${i}-${Date.now()}@example.com`;
      this.id = null;
    }
    headers(extra = {}) {
      const cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
      return { origin: ORIGIN, ...(cookie ? { cookie } : {}), ...extra };
    }
    async call(op, method, url, { json, form } = {}) {
      const headers = this.headers(
        json ? { 'content-type': 'application/json' } : {},
      );
      const t = performance.now();
      let status = 0;
      let body;
      try {
        const res = await fetch(BASE + url, {
          method,
          headers,
          body: json ? JSON.stringify(json) : form,
        });
        status = res.status;
        for (const c of res.headers.getSetCookie?.() ?? []) {
          const [kv] = c.split(';');
          const [k, v] = kv.split('=');
          if (v === '' || /max-age=0/i.test(c)) this.jar.delete(k);
          else this.jar.set(k, v);
        }
        body = Buffer.from(await res.arrayBuffer());
      } catch (e) {
        status = `ERR:${e.cause?.code ?? e.message}`.slice(0, 40);
      }
      record(op, performance.now() - t, status);
      return { status, body };
    }
    async signUp() {
      const r = await this.call('register', 'POST', '/auth/register', {
        json: { email: this.email, password: 'correct-horse-battery-1' },
      });
      if (r.status !== 201) throw new Error(`register ${r.status} ${r.body}`);
      this.id = JSON.parse(r.body).id;
    }
  }
  const file = (name, content, fields) => {
    const f = new FormData();
    f.set('file', new Blob([content]), name);
    for (const [k, v] of Object.entries(fields)) f.set(k, v);
    return f;
  };

  const users = [];
  const t0 = Date.now();
  for (let i = 0; i < VUS; i += 4) {
    await Promise.all(
      Array.from({ length: Math.min(4, VUS - i) }, async (_, k) => {
        const u = new User(i + k);
        await u.signUp();
        users.push(u);
      }),
    );
  }
  console.log(`# ${users.length} users registered in ${Date.now() - t0}ms`);

  // Sampling runs in its own thread so the driver's load does not distort it.
  const { Worker } = require('node:worker_threads');
  const samples = [];
  const sampler = new Worker(
    `
    const { parentPort, workerData } = require('node:worker_threads');
    const { execFileSync } = require('node:child_process');
    const { Client } = require('pg');
    const rssMb = (pid) => {
      try {
        const out = execFileSync('tasklist', ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
        const m = /"([0-9,. ]+) K"/.exec(out);
        return m ? Math.round(Number(m[1].replace(/[^0-9]/g, '')) / 1024) : null;
      } catch { return null; }
    };
    (async () => {
      const c = new Client({ connectionString: workerData.dbUrl });
      await c.connect();
      let stop = false;
      parentPort.on('message', () => (stop = true));
      while (!stop) {
        const conns = (await c.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database()')).rows[0].n;
        const t = performance.now();
        const h = await fetch(workerData.base + '/health').catch(() => null);
        const healthMs = performance.now() - t;
        parentPort.postMessage({ rss: rssMb(workerData.pid), conns, healthMs, healthOk: !!h && h.ok });
        await new Promise((r) => setTimeout(r, 1000));
      }
      await c.end();
      parentPort.postMessage({ done: true });
    })();`,
    { eval: true, workerData: { dbUrl: db.url, base: BASE, pid: server.pid } },
  );
  const sampled = new Promise((resolve) =>
    sampler.on('message', (m) => (m.done ? resolve() : samples.push(m))),
  );

  let running = true;
  const deadline = Date.now() + SECONDS * 1000;
  let deletions = 0;
  const vu = async (u, idx) => {
    while (Date.now() < deadline) {
      const r = Math.random();
      if (r < 0.4)
        await u.call('convert csv->json (save)', 'POST', '/api/convert', {
          form: file('a.csv', csv, { targetFormat: 'json', save: 'true' }),
        });
      else if (r < 0.55)
        await u.call('convert png->jpeg', 'POST', '/api/images/convert', {
          form: file('a.png', png, { targetFormat: 'jpeg' }),
        });
      else if (r < 0.65)
        await u.call('convert svg->png', 'POST', '/api/images/convert', {
          form: file('a.svg', svg, { targetFormat: 'png' }),
        });
      else if (r < 0.8)
        await u.call(
          'history list',
          'GET',
          '/api/transformations/history?limit=20',
        );
      else if (r < 0.88)
        await u.call('avatar upload', 'PUT', `/users/${u.id}/photo`, {
          form: file('a.png', png, {}),
        });
      else if (r < 0.95) await u.call('me', 'GET', '/auth/me');
      else
        await u.call('profile patch', 'PATCH', `/users/${u.id}`, {
          json: { displayName: `n${Math.random().toString(36).slice(2, 8)}` },
        });
      await sleep(Math.random() * 50);
    }
  };
  // Deletions via admin API while traffic runs: sacrificial users.
  const admin = new User(-1);
  admin.email = 'admin@example.com';
  await admin.call('admin login', 'POST', '/auth/login', {
    json: { email: admin.email, password: 'admin-password-123' },
  });
  const doomed = [];
  for (let i = 0; i < 6; i++) {
    const u = new User(1000 + i);
    await u.signUp();
    await u.call('convert csv->json (save)', 'POST', '/api/convert', {
      form: file('a.csv', csv, { targetFormat: 'json', save: 'true' }),
    });
    doomed.push(u);
  }
  const reaper = (async () => {
    for (const u of doomed) {
      await sleep((SECONDS * 1000) / (doomed.length + 1));
      const r = await admin.call(
        'admin delete user',
        'DELETE',
        `/users/${u.id}`,
      );
      if (r.status === 202) deletions++;
    }
  })();

  console.log(`# driving ${VUS} virtual users for ${SECONDS}s`);
  await Promise.all([...users.map(vu), reaper]);
  const loadEnd = Date.now();
  running = false;
  sampler.postMessage('stop');
  await sampled;

  // ---- drain ---------------------------------------------------------------
  const q = new Client({ connectionString: db.url });
  await q.connect();
  const backlog = async () =>
    (
      await q.query(`SELECT
      (SELECT count(*) FROM "TransformationSaveJob")::int AS save_jobs,
      (SELECT count(*) FROM "StorageCleanupJob")::int AS cleanup_jobs,
      (SELECT count(*) FROM "UserDeletionJob" WHERE status <> 'DONE')::int AS deletion_open,
      (SELECT count(*) FROM "TransformationHistory" WHERE "saveState" = 'PENDING')::int AS pending_saves`)
    ).rows[0];
  const drainStart = Date.now();
  let b = await backlog();
  const initialBacklog = b;
  while (
    Object.values(b).some((n) => n > 0) &&
    Date.now() - drainStart < 120_000
  ) {
    await sleep(1000);
    b = await backlog();
  }
  const drainMs = Date.now() - drainStart;
  const integrity = (
    await q.query(`SELECT
      (SELECT count(*) FROM "User" WHERE status = 'DELETED')::int AS deleted_users,
      (SELECT count(*) FROM "TransformationHistory" h JOIN "User" u ON u.id = h."userId" WHERE u.status = 'DELETED')::int AS history_of_deleted,
      (SELECT count(*) FROM "TransformationHistory" WHERE "saveState" = 'FAILED')::int AS failed_saves,
      (SELECT count(*) FROM "UserDeletionJob" WHERE status = 'FAILED')::int AS failed_deletions`)
  ).rows[0];
  await q.end();
  const finalSample = { rss: rssMb(server.pid) };

  server.kill();
  await sleep(500);
  await db.drop();

  // ---- report --------------------------------------------------------------
  const ops = {};
  let total = 0,
    bad = 0;
  for (const [op, s] of stats) {
    const n = s.lat.length;
    const errors = Object.entries(s.codes)
      .filter(([c]) => !/^(2\d\d|202)$/.test(c))
      .reduce((a, [, v]) => a + v, 0);
    ops[op] = {
      n,
      p50: +pct(s.lat, 50).toFixed(1),
      p95: +pct(s.lat, 95).toFixed(1),
      p99: +pct(s.lat, 99).toFixed(1),
      max: +Math.max(...s.lat).toFixed(1),
      codes: s.codes,
    };
    total += n;
    bad += errors;
  }
  const rss = samples.map((s) => s.rss).filter(Boolean);
  const half = Math.floor(rss.length / 2);
  const report = {
    seconds: SECONDS,
    vus: VUS,
    requests: total,
    rps: +(total / SECONDS).toFixed(1),
    non2xx: bad,
    ops,
    health: {
      p50: +pct(
        samples.map((s) => s.healthMs),
        50,
      ).toFixed(1),
      p99: +pct(
        samples.map((s) => s.healthMs),
        99,
      ).toFixed(1),
      failures: samples.filter((s) => !s.healthOk).length,
    },
    memoryMb: {
      start: rss[0],
      peak: Math.max(...rss),
      end: finalSample.rss,
      firstHalfMax: Math.max(...rss.slice(0, half)),
      secondHalfMax: Math.max(...rss.slice(half)),
    },
    dbConnections: { max: Math.max(...samples.map((s) => s.conns)) },
    drain: { initialBacklog, remaining: b, ms: drainMs },
    integrity,
    deletionsRequested: deletions,
    serverLogErrors: logs
      .join('')
      .split('\n')
      .filter((l) => /"level":(50|60)|ERROR|Unhandled|ECONNREFUSED/.test(l))
      .slice(0, 8),
  };
  console.log(JSON.stringify(report, null, 2));
  const out = arg('out');
  if (out)
    require('node:fs').writeFileSync(out, JSON.stringify(report, null, 2));
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
