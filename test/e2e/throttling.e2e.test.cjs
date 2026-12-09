'use strict';
/**
 * #6 and #7: throttling survives a Redis outage, and per-IP buckets depend on
 * TRUST_PROXY (distinct X-Forwarded-For only count as distinct clients when a
 * proxy is trusted).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { Logger } = require('@nestjs/common');
const { dist, freshModules, startApp } = require('./helpers.cjs');

async function withApp(env, fn, options) {
  const saved = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  let ctx;
  try {
    freshModules();
    ctx = await startApp(options);
    await fn(ctx);
  } finally {
    await ctx?.app.close();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const hit = (ctx, headers = {}) =>
  ctx.fastify
    .inject({ method: 'GET', url: '/auth/me', headers })
    .then((r) => r.statusCode);

describe('Redis outage (#6)', () => {
  const base = { THROTTLE_GLOBAL_LIMIT: '1000', THROTTLE_GLOBAL_TTL: '10000' };

  it('requests still succeed, quickly, when nothing listens on REDIS_URL', async () => {
    await withApp(
      { ...base, REDIS_URL: 'redis://127.0.0.1:6391' },
      async (ctx) => {
        const started = Date.now();
        for (let i = 0; i < 10; i += 1) assert.equal(await hit(ctx), 401); // not 500
        assert.ok(
          Date.now() - started < 3000,
          'requests must not hang on a dead Redis',
        );
      },
    );
  });

  it('requests still succeed when Redis completes the handshake but then stalls every command', async () => {
    const sockets = new Set();
    const blackhole = net.createServer((s) => {
      sockets.add(s);
      // Looks healthy to ioredis (INFO ready check, CLIENT SETINFO) but never
      // answers a real command, so only commandTimeout can free the request.
      s.on('data', (chunk) => {
        // Reply per command name (RESP arrays), several may be pipelined.
        const commands = /\*\d+\r\n\$\d+\r\n([A-Za-z]+)\r\n/g;
        for (const [, name] of chunk.toString().matchAll(commands)) {
          if (name.toUpperCase() === 'INFO')
            s.write('$11\r\nloading:0\r\n\r\n');
          else if (/^(CLIENT|SELECT|AUTH|HELLO)$/i.test(name))
            s.write('+OK\r\n');
        }
      });
      s.on('error', () => {});
    });
    await new Promise((r) => blackhole.listen(0, '127.0.0.1', r));
    const { port } = blackhole.address();
    try {
      await withApp(
        { ...base, REDIS_URL: `redis://127.0.0.1:${port}` },
        async (ctx) => {
          const started = Date.now();
          for (let i = 0; i < 5; i += 1) assert.equal(await hit(ctx), 401);
          assert.ok(
            Date.now() - started < 4000,
            'commandTimeout must bound each request',
          );
        },
      );
    } finally {
      for (const s of sockets) s.destroy();
      blackhole.close();
    }
  });

  it('keeps limiting per instance (in memory) while Redis is down', async () => {
    await withApp(
      {
        THROTTLE_GLOBAL_LIMIT: '3',
        THROTTLE_GLOBAL_TTL: '10000',
        REDIS_URL: 'redis://127.0.0.1:6391',
      },
      async (ctx) => {
        const codes = [];
        for (let i = 0; i < 5; i += 1) codes.push(await hit(ctx));
        assert.deepEqual(codes, [401, 401, 401, 429, 429]);
      },
    );
  });

  it('logs the outage and closes the Redis client on shutdown', async () => {
    const errors = [];
    const original = Logger.prototype.error;
    Logger.prototype.error = function (message, ...rest) {
      errors.push(String(message));
      return original.call(this, message, ...rest);
    };
    let storage;
    try {
      await withApp(
        { ...base, REDIS_URL: 'redis://127.0.0.1:6391' },
        async (ctx) => {
          storage = ctx.app.get(
            dist('core/throttler/fail-open-throttler-storage')
              .FailOpenThrottlerStorage,
          );
          await hit(ctx);
          assert.ok(storage.redis.status !== 'end');
        },
      );
    } finally {
      Logger.prototype.error = original;
    }
    assert.ok(
      errors.some((m) => /Redis throttler storage unavailable/.test(m)),
      errors.join('\n'),
    );
    // Closed for good: no further reconnect attempts (a client that is still
    // between retries reports 'reconnecting' until its stream event fires).
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(
      storage.redis.manuallyClosing,
      true,
      'Redis client must be closed on shutdown',
    );
    assert.ok(['end', 'reconnecting'].includes(storage.redis.status));
    assert.equal(
      storage.redis.reconnectTimeout ?? null,
      null,
      'no reconnect may be pending',
    );
  });
});

describe('trust proxy (#7)', () => {
  const limit = {
    THROTTLE_GLOBAL_LIMIT: '3',
    THROTTLE_GLOBAL_TTL: '10000',
    REDIS_URL: undefined,
  };

  it('TRUST_PROXY=1: each X-Forwarded-For address gets its own bucket', async () => {
    await withApp({ ...limit, TRUST_PROXY: '1' }, async (ctx) => {
      const a = [];
      for (let i = 0; i < 4; i += 1)
        a.push(await hit(ctx, { 'x-forwarded-for': '203.0.113.1' }));
      assert.deepEqual(a, [401, 401, 401, 429]);
      assert.equal(await hit(ctx, { 'x-forwarded-for': '203.0.113.2' }), 401);
      assert.equal(await hit(ctx, { 'x-forwarded-for': '203.0.113.3' }), 401);
    });
  });

  it('TRUST_PROXY unset: X-Forwarded-For is ignored, so every client shares one bucket', async () => {
    await withApp({ ...limit, TRUST_PROXY: undefined }, async (ctx) => {
      const codes = [];
      for (const ip of [
        '203.0.113.1',
        '203.0.113.2',
        '203.0.113.3',
        '203.0.113.4',
      ]) {
        codes.push(await hit(ctx, { 'x-forwarded-for': ip }));
      }
      assert.deepEqual(codes, [401, 401, 401, 429]);
    });
  });

  it('warns once when X-Forwarded-For is seen but TRUST_PROXY is off', async () => {
    const warnings = [];
    const original = Logger.prototype.warn;
    Logger.prototype.warn = function (message, ...rest) {
      warnings.push(String(message));
      return original.call(this, message, ...rest);
    };
    try {
      await withApp(
        { ...limit, THROTTLE_GLOBAL_LIMIT: '1000', TRUST_PROXY: undefined },
        async (ctx) => {
          await hit(ctx); // no header: no warning
          assert.equal(
            warnings.filter((m) => /X-Forwarded-For/.test(m)).length,
            0,
          );
          await hit(ctx, { 'x-forwarded-for': '203.0.113.9' });
          await hit(ctx, { 'x-forwarded-for': '203.0.113.9' });
          assert.equal(
            warnings.filter((m) => /X-Forwarded-For but TRUST_PROXY/.test(m))
              .length,
            1,
          );
        },
      );
    } finally {
      Logger.prototype.warn = original;
    }
  });

  it('does not warn when a proxy is trusted', async () => {
    const warnings = [];
    const original = Logger.prototype.warn;
    Logger.prototype.warn = function (message, ...rest) {
      warnings.push(String(message));
      return original.call(this, message, ...rest);
    };
    try {
      await withApp(
        { ...limit, THROTTLE_GLOBAL_LIMIT: '1000', TRUST_PROXY: '1' },
        async (ctx) => {
          await hit(ctx, { 'x-forwarded-for': '203.0.113.9' });
          assert.equal(
            warnings.filter((m) => /X-Forwarded-For/.test(m)).length,
            0,
          );
        },
      );
    } finally {
      Logger.prototype.warn = original;
    }
  });
});
