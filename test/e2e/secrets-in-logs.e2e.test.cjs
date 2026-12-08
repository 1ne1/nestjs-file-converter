'use strict';
/**
 * B3: magic-link tokens travel in `?challengeId=..&token=<secret>`. They must
 * not appear in any access-log line or exported span attribute.
 */
process.env.LOG_LEVEL = 'info';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');

// Instrument `http` before anything below requires it.
const {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} = require('@opentelemetry/sdk-trace');
const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
const { dist, startApp } = require('./helpers.cjs');

const SECRET = 'SECRET-TOKEN-VALUE-123';
const QUERY = `challengeId=x&token=${SECRET}`;

const lines = [];
const sink = new Writable({
  write(chunk, _enc, cb) {
    lines.push(chunk.toString());
    cb();
  },
});

let ctx;
before(async () => {
  const { PARAMS_PROVIDER_TOKEN } = require('nestjs-pino');
  const { buildPinoHttpOptions } = dist('core/logging/pino-options');
  ctx = await startApp({
    overrideModule: (builder) =>
      builder.overrideProvider(PARAMS_PROVIDER_TOKEN).useValue({
        pinoHttp: [buildPinoHttpOptions('info'), sink],
      }),
  });
});
after(async () => {
  await ctx?.app.close();
});

test('request logs never contain the query string', async () => {
  lines.length = 0;
  await ctx.fastify.inject({
    method: 'GET',
    url: `/auth/login/confirm?${QUERY}`,
    headers: { referer: `http://localhost:4200/x?${QUERY}` },
  });
  await ctx.fastify.inject({
    method: 'GET',
    url: `/auth/nonexistent?${QUERY}`,
  });
  await new Promise((r) => setTimeout(r, 50));

  const all = lines.join('\n');
  assert.ok(
    all.includes('/auth/login/confirm'),
    `expected a request log line, got: ${all}`,
  );
  assert.ok(!all.includes(SECRET), 'token leaked into a log line');
  assert.ok(
    !all.includes('challengeId=x'),
    'query string leaked into a log line',
  );
});

test('exported spans never contain the query string', async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });
  const { httpInstrumentationOptions } = dist('core/telemetry/redact-span');
  const instrumentation = new HttpInstrumentation(httpInstrumentationOptions);
  instrumentation.setTracerProvider(provider);
  instrumentation.enable();

  // Required only now so the instrumentation patches this copy of `http`.
  const instrumented = require('http');
  const server = instrumented.createServer((req, res) => res.end('ok'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    await new Promise((resolve, reject) => {
      instrumented
        .get(`http://127.0.0.1:${port}/auth/login/confirm?${QUERY}`, (res) => {
          res.resume();
          res.on('end', resolve);
        })
        .on('error', reject);
    });
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    server.close();
    instrumentation.disable();
  }

  const spans = exporter.getFinishedSpans();
  assert.ok(
    spans.length >= 2,
    `expected client and server spans, got ${spans.length}`,
  );
  const dump = JSON.stringify(spans.map((s) => s.attributes));
  assert.ok(
    dump.includes('/auth/login/confirm'),
    'spans should still record the path',
  );
  assert.ok(
    !dump.includes(SECRET),
    `token leaked into span attributes: ${dump}`,
  );
  assert.ok(
    !dump.includes('challengeId'),
    `query leaked into span attributes: ${dump}`,
  );
});
