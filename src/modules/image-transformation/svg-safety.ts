import { BadRequestException } from '@nestjs/common';
import { XMLParser, XMLValidator } from 'fast-xml-parser';

/**
 * SVG is XML that can embed scripts, external resources and style rules, so
 * instead of blacklisting known-bad patterns we parse the document and only
 * accept an explicit allowlist of purely graphical elements. Anything that
 * can reach outside the document (external href/url(), @import, <image>,
 * <foreignObject>, <script>, <animate*>, entities, xml:base) is rejected.
 * This runs before the bytes ever reach the rasteriser.
 */
const ALLOWED_ELEMENTS = new Set([
  'svg',
  'g',
  'defs',
  'symbol',
  'use',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'textPath',
  'title',
  'desc',
  'metadata',
  'style',
  'marker',
  'linearGradient',
  'radialGradient',
  'stop',
  'clipPath',
  'mask',
  'pattern',
  'filter',
  'feBlend',
  'feColorMatrix',
  'feComponentTransfer',
  'feComposite',
  'feConvolveMatrix',
  'feDiffuseLighting',
  'feDisplacementMap',
  'feDistantLight',
  'feDropShadow',
  'feFlood',
  'feFuncA',
  'feFuncB',
  'feFuncG',
  'feFuncR',
  'feGaussianBlur',
  'feMerge',
  'feMergeNode',
  'feMorphology',
  'feOffset',
  'fePointLight',
  'feSpecularLighting',
  'feSpotLight',
  'feTile',
  'feTurbulence',
]);

const MAX_DEPTH = 64;
const MAX_NODES = 50_000;

const FORBIDDEN_CSS =
  /@import|expression\s*\(|behaviou?r\s*:|-moz-binding|image-set\s*\(|\bsrc\s*\(|javascript:/i;
const URL_FUNCTION = /url\(\s*(['"]?)(.*?)\1\s*\)/gi;

export const UNSAFE_SVG_MESSAGE =
  'SVG contains unsafe or unsupported content (scripts, event handlers, or external references)';

type XmlNode = Record<string, unknown>;

const parser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  processEntities: false,
  allowBooleanAttributes: true,
  trimValues: false,
});

function reject(detail: string): never {
  void detail;
  throw new BadRequestException(UNSAFE_SVG_MESSAGE);
}

/** Resolves XML character references so `&#x68;ttp:` cannot hide a scheme. */
function decodeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) =>
      safeCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);?/g, (_m, dec: string) =>
      safeCodePoint(parseInt(dec, 10)),
    )
    .replace(/&(lt|gt|quot|apos|amp);/gi, (_m, name: string) => {
      const map: Record<string, string> = {
        lt: '<',
        gt: '>',
        quot: '"',
        apos: "'",
        amp: '&',
      };
      return map[name.toLowerCase()];
    });
}

function safeCodePoint(code: number): string {
  return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
    ? String.fromCodePoint(code)
    : '';
}

function normalise(value: string): string {
  let out = '';
  for (const ch of decodeXml(value)) {
    const code = ch.codePointAt(0) ?? 0;
    out += code <= 0x20 || code === 0x7f ? ' ' : ch;
  }
  return out.replace(/ +/g, ' ').trim();
}

function assertSafeCss(css: string): void {
  const text = normalise(css);
  if (FORBIDDEN_CSS.test(text)) reject('forbidden css');

  for (const match of text.matchAll(URL_FUNCTION)) {
    if (!match[2].startsWith('#')) reject('external url()');
  }
}

function assertSafeAttribute(name: string, rawValue: unknown): void {
  const attr = name.slice(2); // strip "@_"
  const lower = attr.toLowerCase();
  const value = normalise(typeof rawValue === 'string' ? rawValue : '');

  if (lower.startsWith('on')) reject('event handler');
  if (lower === 'xml:base') reject('xml:base');
  if (lower === 'href' || lower === 'xlink:href') {
    if (!value.startsWith('#')) reject('external href');
    return;
  }
  if (lower === 'style') {
    assertSafeCss(value);
    return;
  }
  if (/url\(/i.test(value) || /javascript:/i.test(value)) {
    assertSafeCss(value);
  }
}

function textOf(children: unknown): string {
  if (!Array.isArray(children)) return '';
  return children
    .map((child) => {
      const text = (child as XmlNode)['#text'];
      return typeof text === 'string' ? text : '';
    })
    .join('');
}

function walk(nodes: unknown, depth: number, counter: { n: number }): void {
  if (depth > MAX_DEPTH) reject('too deep');
  if (!Array.isArray(nodes)) return;

  for (const node of nodes as XmlNode[]) {
    if (++counter.n > MAX_NODES) reject('too many nodes');

    for (const key of Object.keys(node)) {
      if (key === ':@') {
        for (const [attr, value] of Object.entries(
          node[key] as Record<string, unknown>,
        )) {
          assertSafeAttribute(attr, value);
        }
        continue;
      }
      if (key === '#text' || key === '#comment') continue;
      if (key.startsWith('?')) continue; // <?xml ... ?> declaration

      if (!ALLOWED_ELEMENTS.has(key)) reject(`element <${key}>`);

      if (key === 'style') assertSafeCss(textOf(node[key]));
      walk(node[key], depth + 1, counter);
    }
  }
}

export function assertSvgIsSafe(svg: string): void {
  // Entity/DOCTYPE declarations enable XXE and billion-laughs expansion.
  if (/<!\s*(?:doctype|entity)/i.test(svg)) reject('doctype/entity');
  if (XMLValidator.validate(svg) !== true) reject('malformed xml');

  let tree: unknown;
  try {
    tree = parser.parse(svg);
  } catch {
    reject('parse error');
  }

  const roots = (tree as XmlNode[]).filter(
    (node) =>
      !Object.keys(node).every(
        (k) =>
          k.startsWith('?') || k === '#comment' || k === '#text' || k === ':@',
      ),
  );
  if (roots.length !== 1 || !('svg' in roots[0])) reject('root must be <svg>');

  walk(tree, 0, { n: 0 });
}
