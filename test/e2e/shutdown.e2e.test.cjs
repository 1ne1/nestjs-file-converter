'use strict';
/**
 * #12: the built application must exit on SIGTERM even with OpenTelemetry on
 * (a process.once('SIGTERM') in tracing.ts used to remove Node's default exit
 * and nothing else listened), and must flush its telemetry on the way out.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

require('./helpers.cjs'); // applies the e2e environment defaults to process.env
const { applyMigrations, createScratchDb } = require('./migration-harness.cjs');

const ROOT = path.join(__dirname, '../..');
const PORT = 3097;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Windows cannot deliver SIGTERM to a child (kill() terminates it outright), so
 * there the child raises the same event itself, which runs the very same
 * listeners; elsewhere the parent sends a real signal.
 */
const WIN_WRAPPER = `
require('./dist/src/main');
const http = require('node:http');
(async () => {
  for (;;) {
    const ok = await new Promise((resolve) =>
      http.get('http://127.0.0.1:${PORT}/health', (r) => { r.resume(); resolve(r.statusCode === 200); }).on('error', () => resolve(false)));
    if (ok) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  process.stdin.once('data', () => process.emit('SIGTERM'));
})();
`;

describe('graceful shutdown (built app, OTEL_ENABLED=true)', () => {
  let collector;
  let db;
  const received = [];

  before(async () => {
    // Its schedulers must not claim jobs that other e2e files queue in the shared database.
    db = await createScratchDb();
    await applyMigrations(db.client);
    collector = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        received.push({ url: req.url, at: Date.now() });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise((r) => collector.listen(0, '127.0.0.1', r));
  });
  after(async () => {
    collector.closeAllConnections();
    collector.close();
    await db.drop();
  });

  async function boot() {
    const env = {
      ...process.env,
      PORT: String(PORT),
      DATABASE_URL: db.url,
      HEALTH_CHECK_ENABLED: 'true',
      OTEL_ENABLED: 'true',
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.address().port}`,
      LOG_LEVEL: 'warn',
    };
    const win = process.platform === 'win32';
    const child = win
      ? spawn(process.execPath, ['-e', WIN_WRAPPER], {
          cwd: ROOT,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      : spawn(process.execPath, ['dist/src/main.js'], {
          cwd: ROOT,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    const exited = new Promise((resolve) =>
      child.once('exit', (code, signal) => resolve({ code, signal })),
    );

    const deadline = Date.now() + 30_000;
    for (;;) {
      if (Date.now() > deadline) {
        child.kill('SIGKILL');
        assert.fail(`app did not start:\n${output}`);
      }
      const up = await new Promise((resolve) =>
        http
          .get(`http://127.0.0.1:${PORT}/health`, (r) => {
            r.resume();
            resolve(r.statusCode === 200);
          })
          .on('error', () => resolve(false)),
      );
      if (up) break;
      await sleep(200);
    }
    const terminate = () =>
      win ? child.stdin.write('go\n') : child.kill('SIGTERM');
    return { child, exited, terminate, output: () => output };
  }

  it('exits promptly after SIGTERM and flushes telemetry first', async () => {
    const app = await boot();
    // Make the SDK hold spans that its 5s batch timer has not exported yet.
    await new Promise((r) =>
      http.get(`http://127.0.0.1:${PORT}/health`, (res) => {
        res.resume();
        r();
      }),
    );
    const before = received.filter((r) => r.url === '/v1/traces').length;

    const started = Date.now();
    app.terminate();
    const result = await Promise.race([
      app.exited,
      sleep(15_000).then(() => {
        app.child.kill('SIGKILL');
        return 'hung';
      }),
    ]);

    assert.notEqual(
      result,
      'hung',
      `process ignored SIGTERM:\n${app.output()}`,
    );
    assert.ok(Date.now() - started < 12_000, `took ${Date.now() - started}ms`);
    // Nest re-raises the signal when it is done, so a signal exit is correct too.
    assert.ok(
      result.code === 0 ||
        result.signal === 'SIGTERM' ||
        result.code === 1 /* win32 kill */,
      JSON.stringify(result),
    );

    const after = received.filter((r) => r.url === '/v1/traces').length;
    assert.ok(after > before, 'telemetry must be flushed during shutdown');
  });
});
