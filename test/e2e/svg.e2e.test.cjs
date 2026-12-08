'use strict';
// Small pool and short deadline so the timeout and busy cases run in seconds.
process.env.CONVERT_TIMEOUT_SECONDS = '3';
process.env.CONVERT_POOL_SIZE = '2';
process.env.CONVERT_QUEUE_LIMIT = '1';

const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');

const { multipart, registerUser, startApp } = require('./helpers.cjs');

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const XLINK = 'xmlns:xlink="http://www.w3.org/1999/xlink"';
const UNSAFE = /unsafe or unsupported content/;

/** `levels` nested <use> groups of `fan` children each: fan^levels elements. */
function useTree(levels, fan) {
  let defs = '<g id="l0"><rect width="1" height="1"/></g>';
  for (let i = 1; i <= levels; i++) {
    defs += `<g id="l${i}">${`<use href="#l${i - 1}" x="1"/>`.repeat(fan)}</g>`;
  }
  return `<svg ${NS} width="64" height="64"><defs>${defs}</defs><use href="#l${levels}"/></svg>`;
}

// A 400-byte document that keeps the rasteriser busy for ~90s at 4096x4096
// (measured); sharp's own timeout does not interrupt it.
const SLOW = `<svg ${NS} width="4096" height="4096"><filter id="f"><feMorphology operator="dilate" radius="300"/></filter><rect width="4096" height="4096" fill="red" filter="url(#f)"/></svg>`;

describe('SVG through /api/images/convert (e2e)', () => {
  let ctx;
  let user;

  before(async () => {
    ctx = await startApp();
    user = await registerUser(ctx.fastify);
  });
  after(async () => {
    await ctx?.app.close();
  });

  const convert = (svg, fields = {}) => {
    const m = multipart('in.svg', svg, { targetFormat: 'png', ...fields });
    return user.c.post('/api/images/convert', {
      body: m.body,
      headers: m.headers,
    });
  };
  const pixel = async (res) => {
    const { data, info } = await sharp(res.raw)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return {
      rgb: [...data.slice(0, 3)],
      width: info.width,
      height: info.height,
    };
  };

  describe('rejects everything in the review corpus (bug 8)', () => {
    const wrap = (inner, attrs = '') =>
      `<svg ${NS} ${XLINK} ${attrs}>${inner}</svg>`;
    const corpus = {
      'external http href': wrap('<use href="http://evil.example/x.svg#a"/>'),
      'external xlink:href': wrap(
        '<use xlink:href="https://evil.example/x.svg#a"/>',
      ),
      're-bound xlink prefix': wrap(
        '<use x:href="http://evil.example/x.svg#a" xmlns:x="http://www.w3.org/1999/xlink"/>',
      ),
      'entity-encoded scheme': wrap(
        '<use href="&#x68;ttp://evil.example/x.svg#a"/>',
      ),
      'protocol-relative': wrap('<use href="//evil.example/x.svg#a"/>'),
      'file: href': wrap('<use href="file:///etc/passwd"/>'),
      'css escape in url(': wrap(
        '<style>rect{fill:u\\72l(http://evil.example/a)}</style><rect width="1" height="1"/>',
      ),
      'css escape in @import': wrap(
        '<style>@\\69mport "http://evil.example/a.css";</style>',
      ),
      'css comment in @import': wrap(
        '<style>@/**/import "http://evil.example/a.css";</style>',
      ),
      '@import url()': wrap(
        '<style>@import url(http://evil.example/a.css);</style>',
      ),
      'background:image()': wrap(
        `<rect width="1" height="1" style="background:image('http://evil.example/a.png')"/>`,
      ),
      'external url() in style': wrap(
        '<rect width="1" height="1" style="fill:url(http://evil.example/p)"/>',
      ),
      'external url() in attribute': wrap(
        '<rect width="1" height="1" fill="url(//evil.example/p)"/>',
      ),
      'xlink:onclick': wrap(
        '<rect width="1" height="1" xlink:onclick="alert(1)"/>',
      ),
      onload: wrap('', 'onload="alert(1)"'),
      'javascript: on <a>': wrap(
        '<a href="javascript:alert(1)"><rect width="1" height="1"/></a>',
      ),
      '<script>': wrap('<script>alert(1)</script>'),
      '<foreignObject>': wrap(
        '<foreignObject width="1" height="1"><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>',
      ),
      '<image> with an external href': wrap(
        '<image href="http://evil.example/a.png" width="1" height="1"/>',
      ),
      '<image> with an svg data: href': wrap(
        '<image href="data:image/svg+xml;base64,PHN2Zy8+" width="1" height="1"/>',
      ),
      'xml:base': wrap('<use href="#a"/>', 'xml:base="http://evil.example/"'),
      'DOCTYPE with an internal subset': `<!DOCTYPE svg [<!ENTITY a "b">]><svg ${NS}><text>&a;</text></svg>`,
      'external entity': `<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg ${NS}><text>&x;</text></svg>`,
      '<use> cycle': wrap(
        '<g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g><use href="#a"/>',
      ),
      '<use> fan-out bomb': useTree(6, 10),
    };

    for (const [name, svg] of Object.entries(corpus)) {
      it(`400 for: ${name}`, async () => {
        const res = await convert(svg);
        assert.equal(res.status, 400, res.raw.toString().slice(0, 200));
        assert.match(res.body.message, UNSAFE);
      });
    }
  });

  describe('converts legitimate files (bug 9)', () => {
    const redDot = async () =>
      (
        await sharp({
          create: { width: 8, height: 8, channels: 3, background: '#ff0000' },
        })
          .png()
          .toBuffer()
      ).toString('base64');

    const accepted = {
      'an Inkscape document': `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<!-- Created with Inkscape (http://www.inkscape.org/) -->
<svg xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:cc="http://creativecommons.org/ns#" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:svg="http://www.w3.org/2000/svg" ${NS} xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" width="32" height="32" viewBox="0 0 32 32" sodipodi:docname="icon.svg" inkscape:export-filename="C:\\Users\\me\\icon.png">
  <sodipodi:namedview id="base" pagecolor="#ffffff" inkscape:zoom="4"/>
  <metadata id="m"><rdf:RDF><cc:Work rdf:about=""><dc:format>image/svg+xml</dc:format></cc:Work></rdf:RDF></metadata>
  <defs id="d"><inkscape:perspective id="p" sodipodi:type="inkscape:persp3d"/></defs>
  <g inkscape:label="Layer 1" inkscape:groupmode="layer"><svg:rect width="32" height="32" fill="#00ff00"/></g>
</svg>`,
      'an Illustrator-style file with a DOCTYPE, a switch and Adobe data': `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<svg version="1.1" ${NS} ${XLINK} xmlns:i="http://ns.adobe.com/AdobeIllustrator/10.0/" x="0px" y="0px" width="32px" height="32px" viewBox="0 0 32 32">
<switch><g i:extraneous="self"><rect width="32" height="32" fill="#00ff00"/></g></switch></svg>`,
      'a bare DOCTYPE': `<!DOCTYPE svg><svg ${NS} width="32" height="32"><rect width="32" height="32" fill="#00ff00"/></svg>`,
      'a DOCTYPE mentioned in a comment': `<svg ${NS} width="32" height="32"><!-- <!DOCTYPE x> --><rect width="32" height="32" fill="#00ff00"/></svg>`,
      'a web link around a shape': `<svg ${NS} width="32" height="32"><a href="https://example.com/"><rect width="32" height="32" fill="#00ff00"/></a></svg>`,
      'a stylesheet with local references': `<svg ${NS} width="32" height="32"><style>.a{fill:url(#g)}</style><defs><linearGradient id="g"><stop offset="0" stop-color="#00ff00"/><stop offset="1" stop-color="#00ff00"/></linearGradient></defs><rect class="a" width="32" height="32"/></svg>`,
    };

    for (const [name, svg] of Object.entries(accepted)) {
      it(`converts ${name}`, async () => {
        const res = await convert(svg);
        assert.equal(res.status, 201, res.raw.toString().slice(0, 300));
        const { rgb, width, height } = await pixel(res);
        assert.equal(width, 32);
        assert.equal(height, 32);
        assert.ok(rgb[1] > 200 && rgb[0] < 60, `expected green, got ${rgb}`);
      });
    }

    it('draws an embedded data: png', async () => {
      const svg = `<svg ${NS} ${XLINK} width="16" height="16"><image width="16" height="16" xlink:href="data:image/png;base64,${await redDot()}"/></svg>`;
      const res = await convert(svg);
      assert.equal(res.status, 201, res.raw.toString().slice(0, 300));
      const { rgb } = await pixel(res);
      assert.ok(rgb[0] > 200 && rgb[1] < 60, `expected red, got ${rgb}`);
    });

    it('rejects an embedded image whose bytes are not an image', async () => {
      const lie = Buffer.from('<svg/>').toString('base64');
      const res = await convert(
        `<svg ${NS} width="4" height="4"><image width="4" height="4" href="data:image/png;base64,${lie}"/></svg>`,
      );
      assert.equal(res.status, 400);
    });

    it('still converts a moderately heavy <use> tree', async () => {
      const res = await convert(useTree(3, 10));
      assert.equal(res.status, 201);
    });
  });

  describe('size limits (400, never an out-of-memory)', () => {
    const sized = (attrs) =>
      `<svg ${NS} ${attrs}><rect width="9" height="9"/></svg>`;

    for (const [name, attrs] of Object.entries({
      'width/height above 4096': 'width="5000" height="10"',
      'a huge square': 'width="60000" height="60000"',
      'a size outside the int range': 'width="1000000000" height="1000000000"',
      'a huge viewBox with no size': 'viewBox="0 0 90000 90000"',
      'a size in em units': 'width="500em" height="5em"',
      'a size in inches': 'width="100in" height="1in"',
    })) {
      it(`400 for ${name}`, async () => {
        const res = await convert(sized(attrs));
        assert.equal(res.status, 400, res.raw.toString().slice(0, 200));
        assert.match(res.body.message, /dimensions/i);
      });
    }

    it('accepts exactly the limit', async () => {
      const res = await convert(sized('width="4096" height="8"'));
      assert.equal(res.status, 201);
      assert.equal((await pixel(res)).width, 4096);
    });

    it('rejects a requested output size above the limit', async () => {
      const res = await convert(sized('width="10" height="10"'), {
        width: '5000',
      });
      assert.equal(res.status, 400);
    });
  });

  describe('rasteriser deadline', () => {
    it('answers 504 near the deadline for an SVG sharp cannot interrupt, and stays usable', async () => {
      const started = Date.now();
      const res = await convert(SLOW);
      const took = Date.now() - started;

      assert.equal(res.status, 504, res.raw.toString().slice(0, 200));
      // 3s deadline. Without the child process this took ~90s.
      assert.ok(took < 8000, `took ${took}ms`);

      const after = await convert(sized10());
      assert.equal(after.status, 201);
    });

    it('sheds load with 503 instead of queueing without bound', async () => {
      // pool 2 + queue 1: of five slow requests two run, one waits, two are refused.
      const results = await Promise.all(
        Array.from({ length: 5 }, () => convert(SLOW)),
      );
      const statuses = results.map((r) => r.status).sort();
      assert.equal(
        statuses.filter((s) => s === 503).length,
        2,
        statuses.join(),
      );
      assert.equal(
        statuses.filter((s) => s === 504).length,
        3,
        statuses.join(),
      );
      const busy = results.find((r) => r.status === 503);
      assert.equal(busy.body.code, 'conversion_busy');
    });

    it('answers every request exactly once across many short-lived children', async () => {
      // Guards the message-vs-exit race: a child that has answered and exited
      // must never be reported as a crash.
      const results = [];
      for (let batch = 0; batch < 12; batch++) {
        results.push(
          ...(await Promise.all([1, 2, 3].map(() => convert(sized10())))),
        );
      }
      assert.deepEqual([...new Set(results.map((r) => r.status))], [201]);
    });
  });

  function sized10() {
    return `<svg ${NS} width="10" height="10"><rect width="10" height="10"/></svg>`;
  }
});
