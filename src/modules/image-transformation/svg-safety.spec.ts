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

  it('throws for a DOCTYPE declaration', () => {
    const svg = '<!DOCTYPE svg><svg></svg>';
    expect(() => assertSvgIsSafe(svg)).toThrow(BadRequestException);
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
    ['javascript: in an attribute', wrap('<a/>')],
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

  it('rejects documents nested deeper than the limit', () => {
    const deep = '<g>'.repeat(80) + '</g>'.repeat(80);
    expect(() => assertSvgIsSafe(wrap(deep))).toThrow(BadRequestException);
  });

  it('rejects documents with too many nodes', () => {
    const wide = '<rect/>'.repeat(50_001);
    expect(() => assertSvgIsSafe(wrap(wide))).toThrow(BadRequestException);
  });
});
