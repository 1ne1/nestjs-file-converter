'use strict';
/**
 * #15: a form field that arrives in a later TCP chunk than the file (which the
 * controllers read first) must still be seen. Fastify's inject delivers the
 * whole body at once, so these tests use a real socket and write the body in
 * pieces with pauses between them.
 */
const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { ORIGIN, registerUser, startApp } = require('./helpers.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('multipart fields arriving after the file (real socket)', () => {
  let ctx;
  let port;
  let cookie;

  before(async () => {
    ctx = await startApp();
    await ctx.app.listen(0, '127.0.0.1');
    port = ctx.app.getHttpServer().address().port;
    const { c } = await registerUser(ctx.fastify);
    cookie = [...c.jar].map(([k, v]) => `${k}=${v}`).join('; ');
  });
  after(async () => ctx?.app.close());

  /** Sends `pieces` as separate writes, `gapMs` apart, and returns {status, body}. */
  function send(path, boundary, pieces, gapMs) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path,
          method: 'POST',
          headers: {
            'content-type': `multipart/form-data; boundary=${boundary}`,
            'transfer-encoding': 'chunked',
            cookie,
            origin: ORIGIN,
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (d) => chunks.push(d));
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              body: Buffer.concat(chunks).toString(),
            }),
          );
        },
      );
      req.on('error', reject);
      (async () => {
        for (const piece of pieces) {
          req.write(piece);
          await sleep(gapMs);
        }
        req.end();
      })();
    });
  }

  const B = '----slowboundary';
  const filePart = (name, content) =>
    `--${B}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n${content}\r\n`;
  const field = (name, value) =>
    `--${B}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const end = `--${B}--\r\n`;

  it('file conversion: targetFormat in a later chunk', async () => {
    const res = await send(
      '/api/convert',
      B,
      [filePart('a.csv', 'a,b\n1,2\n'), field('targetFormat', 'json'), end],
      400,
    );
    assert.equal(res.status, 201, res.body);
    assert.deepEqual(JSON.parse(res.body), [{ a: '1', b: '2' }]);
  });

  it('file conversion: the field split mid-part across chunks', async () => {
    const part = field('targetFormat', 'json');
    const cut = Math.floor(part.length / 2);
    const res = await send(
      '/api/convert',
      B,
      [
        filePart('a.csv', 'a,b\n1,2\n') + part.slice(0, cut),
        part.slice(cut),
        end,
      ],
      400,
    );
    assert.equal(res.status, 201, res.body);
  });

  it('file conversion: several trailing fields, each in its own chunk', async () => {
    const res = await send(
      '/api/convert',
      B,
      [
        filePart('a.csv', 'a,b\n1,2\n'),
        field('save', 'false'),
        field('targetFormat', 'json'),
        end,
      ],
      300,
    );
    assert.equal(res.status, 201, res.body);
  });

  it('image conversion: targetFormat and size in later chunks', async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>';
    const res = await send(
      '/api/images/convert',
      B,
      [
        filePart('a.svg', svg),
        field('targetFormat', 'png'),
        field('width', '16'),
        end,
      ],
      400,
    );
    assert.equal(res.status, 201, res.body);
  });
});
