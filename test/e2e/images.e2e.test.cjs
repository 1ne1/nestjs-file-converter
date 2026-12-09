'use strict';
const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { multipart, registerUser, startApp } = require('./helpers.cjs');

describe('raster conversions (e2e)', () => {
  let ctx;
  let user;
  let png;
  let jpeg;

  before(async () => {
    ctx = await startApp();
    user = await registerUser(ctx.fastify);
    const base = {
      create: { width: 8, height: 8, channels: 3, background: '#336699' },
    };
    png = await sharp(base).png().toBuffer();
    jpeg = await sharp(base).jpeg().toBuffer();
  });
  after(async () => ctx?.app.close());

  const convert = (name, content, targetFormat) => {
    const m = multipart(name, content, { targetFormat });
    return user.c.post('/api/images/convert', {
      body: m.body,
      headers: m.headers,
    });
  };

  it('png -> jpeg and jpeg -> png convert', async () => {
    assert.equal((await convert('a.png', png, 'jpeg')).status, 201);
    assert.equal((await convert('a.jpg', jpeg, 'png')).status, 201);
  });

  for (const [name, content, target] of [
    ['a.png', () => png, 'png'],
    ['a.jpg', () => jpeg, 'jpeg'],
    ['a.jpeg', () => jpeg, 'jpeg'],
  ]) {
    it(`${name} -> ${target} is refused with 400 (same-format re-encode)`, async () => {
      const res = await convert(name, content(), target);
      assert.equal(res.status, 400, res.raw.toString().slice(0, 200));
      assert.match(res.body.message, /Unsupported conversion/);
    });
  }

  it('refuses a second file part and reads fields placed before the file', async () => {
    const boundary = '----two';
    const part = (n, c) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${n}"\r\nContent-Type: application/octet-stream\r\n\r\n${c}\r\n`;
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="targetFormat"\r\n\r\njson\r\n`,
      ),
      Buffer.from(part('a.csv', 'a,b\n1,2\n')),
      Buffer.from(part('b.csv', 'x\n1\n')),
      Buffer.from(`--${boundary}--\r\n`),
    ]);
    const res = await user.c.post('/api/convert', {
      body,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    });
    assert.equal(res.status, 400, res.raw.toString().slice(0, 200));
    assert.match(res.body.message, /Only one file/);

    const ok = await user.c.post('/api/convert', {
      body: Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="targetFormat"\r\n\r\njson\r\n`,
        ),
        Buffer.from(part('a.csv', 'a,b\n1,2\n')),
        Buffer.from(`--${boundary}--\r\n`),
      ]),
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    });
    assert.equal(ok.status, 201, ok.raw.toString().slice(0, 200));
  });
});
