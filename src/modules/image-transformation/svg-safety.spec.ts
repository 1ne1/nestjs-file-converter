import { BadRequestException } from '@nestjs/common';

import { assertSvgIsSafe } from './svg-safety';

describe('assertSvgIsSafe', () => {
  it('does not throw for a plain safe SVG', () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>';
    expect(() => assertSvgIsSafe(svg)).not.toThrow();
  });

  it('does not throw for an internal fragment reference', () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g"/></defs><rect fill="url(#g)" xlink:href="#g"/></svg>';
    expect(() => assertSvgIsSafe(svg)).not.toThrow();
  });

  it('throws for an embedded script tag', () => {
    const svg = '<svg><script>alert(1)</script></svg>';
    expect(() => assertSvgIsSafe(svg)).toThrow(BadRequestException);
  });

  it('throws for a script tag regardless of case', () => {
    const svg = '<svg><SCRIPT>alert(1)</SCRIPT></svg>';
    expect(() => assertSvgIsSafe(svg)).toThrow(BadRequestException);
  });

  it('throws for an onclick event handler attribute', () => {
    const svg = '<svg><rect onclick="alert(1)" width="1" height="1"/></svg>';
    expect(() => assertSvgIsSafe(svg)).toThrow(BadRequestException);
  });

  it('throws for an onload event handler attribute', () => {
    const svg = '<svg onload="alert(1)"></svg>';
    expect(() => assertSvgIsSafe(svg)).toThrow(BadRequestException);
  });

  it('accepts a bare DOCTYPE, which older exporters always write', () => {
    expect(() =>
      assertSvgIsSafe(
        '<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"/>',
      ),
    ).not.toThrow();
    expect(() =>
      assertSvgIsSafe(
        '<?xml version="1.0"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg xmlns="http://www.w3.org/2000/svg"/>',
      ),
    ).not.toThrow();
  });

  it('does not mistake a DOCTYPE inside a comment for a declaration', () => {
    expect(() =>
      assertSvgIsSafe(
        '<svg xmlns="http://www.w3.org/2000/svg"><!-- <!DOCTYPE x [<!ENTITY y "z">]> --><rect/></svg>',
      ),
    ).not.toThrow();
  });

  it('throws for an ENTITY declaration', () => {
    const svg =
      '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg>&xxe;</svg>';
    expect(() => assertSvgIsSafe(svg)).toThrow(BadRequestException);
  });

  it('throws for an external http href reference', () => {
    const svg = '<svg><image href="http://evil.example.com/track.png"/></svg>';
    expect(() => assertSvgIsSafe(svg)).toThrow(BadRequestException);
  });

  it('throws for an external https xlink:href reference', () => {
    const svg =
      '<svg xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="https://evil.example.com/track.png"/></svg>';
    expect(() => assertSvgIsSafe(svg)).toThrow(BadRequestException);
  });

  it('throws for an external ftp reference', () => {
    const svg = '<svg><image href="ftp://evil.example.com/file"/></svg>';
    expect(() => assertSvgIsSafe(svg)).toThrow(BadRequestException);
  });

  it('includes a descriptive message', () => {
    const svg = '<svg><script>alert(1)</script></svg>';
    try {
      assertSvgIsSafe(svg);
      throw new Error('expected assertSvgIsSafe to throw');
    } catch (error) {
      expect((error as BadRequestException).message).toContain('unsafe');
    }
  });
});

describe('assertSvgIsSafe allowlist (bypass attempts)', () => {
  const wrap = (inner: string, attrs = '') =>
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ${attrs}>${inner}</svg>`;

  it.each([
    [
      'entity-encoded scheme',
      wrap('<use href="&#x68;ttp://evil.example/x.svg#a"/>'),
    ],
    [
      'decimal-encoded scheme',
      wrap('<use href="&#104;ttp://evil.example/x.svg"/>'),
    ],
    [
      'protocol-relative href',
      wrap('<use xlink:href="//evil.example/x.svg#a"/>'),
    ],
    ['file: href', wrap('<use href="file:///etc/passwd"/>')],
    ['data: href', wrap('<use href="data:image/svg+xml;base64,AAAA"/>')],
    ['relative href', wrap('<use href="other.svg#a"/>')],
    [
      'external url() in attribute',
      wrap('<rect fill="url(http://evil.example/p)"/>'),
    ],
    [
      'external url() in style attr',
      wrap('<rect style="fill:url(//evil.example/p)"/>'),
    ],
    [
      '@import in <style>',
      wrap('<style>@import url(http://evil.example/a.css);</style>'),
    ],
    [
      'external url() in <style>',
      wrap('<style>rect{fill:url("http://evil.example/p")}</style>'),
    ],
    ['<image>', wrap('<image href="#a"/>')],
    ['<foreignObject>', wrap('<foreignObject><div/></foreignObject>')],
    [
      '<animate> retargeting an href',
      wrap(
        '<use id="a"/><animate href="#a" attributeName="href" to="http://x"/>',
      ),
    ],
    ['<script> inside an allowed container', wrap('<g><script>1</script></g>')],
    ['xml:base', wrap('<use href="#a"/>', 'xml:base="http://evil.example/"')],
    ['uppercase event handler', wrap('<rect ONCLICK="x()"/>')],
    ['javascript: href on <a>', wrap('<a href="javascript:alert(1)"/>')],
    ['javascript: href on <use>', wrap('<use href="javascript:alert(1)"/>')],
    [
      'entity-encoded javascript: on <a>',
      wrap('<a href="&#106;avascript:x"/>'),
    ],
    ['data:text/html href on <a>', wrap('<a href="data:text/html,x"/>')],
    [
      '<image> with an http href',
      wrap('<image href="http://evil.example/a.png"/>'),
    ],
    [
      '<image> with an svg data: href',
      wrap('<image href="data:image/svg+xml;base64,AAAA"/>'),
    ],
    [
      '<image> with a non-base64 data: href',
      wrap('<image href="data:image/png,x"/>'),
    ],
    // --- bypasses from the review (bug 8) ---
    [
      're-bound xlink prefix',
      wrap(
        '<use x:href="http://evil.example/a.svg#a" xmlns:x="http://www.w3.org/1999/xlink"/>',
      ),
    ],
    [
      'unprefixed-then-prefixed href',
      wrap('<use foo:href="http://evil.example/a"/>'),
    ],
    ['xlink:onclick', wrap('<rect xlink:onclick="x()" width="1" height="1"/>')],
    [
      're-bound event attribute',
      wrap('<rect z:onload="x()" xmlns:z="urn:z"/>'),
    ],
    [
      'css escape in url(',
      wrap('<style>rect{fill:u\\72l(http://evil.example/a)}</style>'),
    ],
    [
      'css escape in @import',
      wrap('<style>@\\69mport "http://evil.example/a.css";</style>'),
    ],
    [
      'css escape in an attribute',
      wrap('<rect fill="u\\72l(http://evil.example/a)"/>'),
    ],
    [
      'css comment inside @import',
      wrap('<style>@/**/import "http://evil.example/a.css";</style>'),
    ],
    [
      'css comment inside url(',
      wrap('<style>rect{fill:u/**/rl(http://evil.example/a)}</style>'),
    ],
    [
      'unterminated css comment',
      wrap('<style>rect{fill:red} /* x @import "http://e/";</style>'),
    ],
    [
      'background:image()',
      wrap('<rect style="background:image(\'http://evil.example/a.png\')"/>'),
    ],
    [
      'image-set()',
      wrap('<rect style="background:image-set(\'http://e/a.png\' 1x)"/>'),
    ],
    [
      'cross-fade()',
      wrap('<rect style="background:cross-fade(url(#a), url(http://e/a))"/>'),
    ],
    [
      'unterminated url(',
      wrap('<rect style="fill:url(http://evil.example/a"/>'),
    ],
    [
      'url() with a quoted external target',
      wrap('<rect style="fill:url( \'http://e/a\' )"/>'),
    ],
    [
      'external DTD with internal subset',
      '<!DOCTYPE svg [<!ENTITY a "b">]><svg xmlns="http://www.w3.org/2000/svg"/>',
    ],
    [
      'DOCTYPE after the root',
      '<svg xmlns="http://www.w3.org/2000/svg"/><!DOCTYPE svg>',
    ],
    [
      'two DOCTYPEs',
      '<!DOCTYPE svg><!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"/>',
    ],
    ['ENTITY outside a DOCTYPE', wrap('<!ENTITY a "b">')],
    [
      'SVG-namespace script behind a prefix',
      '<s:svg xmlns:s="http://www.w3.org/2000/svg"><s:script>1</s:script></s:svg>',
    ],
    [
      'XHTML element in an editor-looking wrapper',
      wrap('<h:div xmlns:h="http://www.w3.org/1999/xhtml">x</h:div>'),
    ],
    ['element with an unbound prefix', wrap('<inkscape:namedview/>')],
    [
      '<set> animating an href',
      wrap('<use id="a"/><set href="#a" attributeName="href" to="x"/>'),
    ],
    [
      '<use> cycle',
      wrap('<g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g>'),
    ],
    ['<use> pointing at itself', wrap('<use id="a" href="#a"/>')],
    ['unknown namespace element', wrap('<svg:rect/>')],
    ['malformed xml', '<svg><rect></svg>'],
    ['non-svg root', '<html><body/></html>'],
    ['two roots', '<svg/><svg/>'],
    ['empty input', ''],
  ])('rejects %s', (_label, svg) => {
    expect(() => assertSvgIsSafe(svg)).toThrow(BadRequestException);
  });

  it('accepts common graphical features', () => {
    const svg = `<?xml version="1.0" encoding="UTF-8"?>
<!-- a comment -->
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100" style="background:#fff">
  <title>t</title>
  <style>.a{fill:url(#g)}</style>
  <defs>
    <linearGradient id="g"><stop offset="0" stop-color="red"/></linearGradient>
    <filter id="f"><feGaussianBlur stdDeviation="2"/></filter>
    <symbol id="s"><circle r="5"/></symbol>
  </defs>
  <g filter="url(#f)"><use xlink:href="#s" x="1"/><path d="M0 0L10 10" class="a"/><text>hi &amp; bye</text></g>
</svg>`;
    expect(() => assertSvgIsSafe(svg)).not.toThrow();
  });

  describe('legitimate files from real editors', () => {
    it('accepts an Inkscape document', () => {
      const svg = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<!-- Created with Inkscape (http://www.inkscape.org/) -->
<svg xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:cc="http://creativecommons.org/ns#" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:svg="http://www.w3.org/2000/svg" xmlns="http://www.w3.org/2000/svg" xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" width="64" height="64" viewBox="0 0 64 64" sodipodi:docname="icon.svg" inkscape:version="1.2" inkscape:export-filename="C:\\Users\\me\\icon.png">
  <sodipodi:namedview id="base" pagecolor="#ffffff" inkscape:zoom="4" inkscape:window-maximized="1"/>
  <metadata id="m"><rdf:RDF><cc:Work rdf:about=""><dc:format>image/svg+xml</dc:format><dc:type rdf:resource="http://purl.org/dc/dcmitype/StillImage"/></cc:Work></rdf:RDF></metadata>
  <defs id="d"><inkscape:perspective id="p" sodipodi:type="inkscape:persp3d"/></defs>
  <g inkscape:label="Layer 1" inkscape:groupmode="layer" id="layer1"><svg:rect width="10" height="10" id="r"/></g>
</svg>`;
      expect(() => assertSvgIsSafe(svg)).not.toThrow();
    });

    it('accepts an Illustrator-style document with a switch, foreign data and a bare DOCTYPE', () => {
      const svg = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<svg version="1.1" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:i="http://ns.adobe.com/AdobeIllustrator/10.0/" x="0px" y="0px" viewBox="0 0 10 10">
<switch><foreignObject/><g i:extraneous="self"><rect width="1" height="1"/></g></switch></svg>`;
      // <foreignObject> is still refused, wherever it sits.
      expect(() => assertSvgIsSafe(svg)).toThrow(BadRequestException);
      expect(() =>
        assertSvgIsSafe(svg.replace('<foreignObject/>', '')),
      ).not.toThrow();
    });

    it('accepts <a> with a web link, but not with a script link', () => {
      const wrapA = (href: string) =>
        `<svg xmlns="http://www.w3.org/2000/svg"><a href="${href}"><text>x</text></a></svg>`;
      expect(() =>
        assertSvgIsSafe(wrapA('https://example.com/')),
      ).not.toThrow();
      expect(() => assertSvgIsSafe(wrapA('#anchor'))).not.toThrow();
      expect(() => assertSvgIsSafe(wrapA('javascript:alert(1)'))).toThrow(
        BadRequestException,
      );
    });

    it('collects <image> data: payloads and refuses everything else', () => {
      const png = Buffer.from('not really a png');
      const report = assertSvgIsSafe(
        `<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,${png.toString('base64')}"/></svg>`,
      );
      expect(report.embeddedImages).toHaveLength(1);
      expect(report.embeddedImages[0].equals(png)).toBe(true);
    });

    it('allows foreign namespaces only inside <metadata>', () => {
      const foreign = '<x:data xmlns:x="urn:vendor"><x:item/></x:data>';
      expect(() =>
        assertSvgIsSafe(
          `<svg xmlns="http://www.w3.org/2000/svg"><metadata>${foreign}</metadata></svg>`,
        ),
      ).not.toThrow();
      expect(() =>
        assertSvgIsSafe(
          `<svg xmlns="http://www.w3.org/2000/svg"><g>${foreign}</g></svg>`,
        ),
      ).toThrow(BadRequestException);
    });
  });

  describe('<use> fan-out', () => {
    const tree = (levels: number, fan: number) => {
      let defs = '<g id="l0"><rect width="1" height="1"/></g>';
      for (let i = 1; i <= levels; i++) {
        defs += `<g id="l${i}">${`<use href="#l${i - 1}"/>`.repeat(fan)}</g>`;
      }
      return wrap(`<defs>${defs}</defs><use href="#l${levels}"/>`);
    };

    it('counts the elements a <use> expands to', () => {
      const { expandedNodes } = assertSvgIsSafe(tree(2, 3));
      // defs(1) + l0(2) + l1(1+3*(1+2)) + l2(1+3*(1+10)) + use(1+34)
      expect(expandedNodes).toBeGreaterThan(30);
      expect(expandedNodes).toBeLessThan(200);
    });

    it('accepts a few thousand expansions', () => {
      expect(() => assertSvgIsSafe(tree(3, 10))).not.toThrow();
    });

    it('rejects an expansion far beyond the document size', () => {
      // ~13 KB of markup that expands to 10^6 elements.
      expect(() => assertSvgIsSafe(tree(6, 10))).toThrow(BadRequestException);
    });

    it('does not follow a <use> to a missing id', () => {
      expect(() =>
        assertSvgIsSafe(wrap('<use href="#nowhere"/>')),
      ).not.toThrow();
    });
  });

  describe('declared size', () => {
    const size = (attrs: string) =>
      assertSvgIsSafe(`<svg xmlns="http://www.w3.org/2000/svg" ${attrs}/>`)
        .declaredSize;

    it('reads width and height, converting absolute units', () => {
      expect(size('width="20" height="30"')).toEqual({ width: 20, height: 30 });
      expect(size('width="1in" height="2in"')).toEqual({
        width: 96,
        height: 192,
      });
    });

    it('falls back to the viewBox, and sees through a huge value', () => {
      expect(size('viewBox="0 0 40 50"')).toEqual({ width: 40, height: 50 });
      expect(size('width="1000000000" height="5"').width).toBe(1e9);
      expect(size('viewBox="0 0 1e9 1e9"').width).toBe(1e9);
    });

    it('is null when it cannot be told', () => {
      expect(size('width="50%" height="2em"')).toEqual({
        width: null,
        height: null,
      });
    });
  });

  it('rejects documents nested deeper than the limit', () => {
    const deep = '<g>'.repeat(80) + '</g>'.repeat(80);
    expect(() => assertSvgIsSafe(wrap(deep))).toThrow(BadRequestException);
  });

  it('rejects documents with too many nodes', () => {
    const wide = '<rect/>'.repeat(50_001);
    expect(() => assertSvgIsSafe(wrap(wide))).toThrow(BadRequestException);
  });
});
