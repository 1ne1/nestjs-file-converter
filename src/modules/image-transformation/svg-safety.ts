import { BadRequestException } from '@nestjs/common';
import { XMLParser, XMLValidator } from 'fast-xml-parser';

/**
 * SVG is XML that can embed scripts, external resources and style rules, so
 * instead of blacklisting known-bad patterns we parse the document and only
 * accept an explicit allowlist of purely graphical elements. Anything that
 * can reach outside the document (external href/url(), @import, <foreignObject>,
 * <script>, <animate*>, entities, xml:base) is rejected. This runs before the
 * bytes ever reach the rasteriser.
 *
 * The rasteriser (librsvg) does not fetch network or file resources, so this
 * is defence in depth, not the only barrier. It stays strict anyway because
 * the rasteriser can be swapped or upgraded.
 *
 * Elements are matched on their *resolved namespace*, never on the prefix:
 * `<x:rect xmlns:x="http://www.w3.org/2000/svg">` is an SVG rect, and
 * `<svg:script>` is an SVG script. Attributes are matched on their local name,
 * so `x:href`, `xlink:href` and a re-bound `foo:onclick` are all treated like
 * `href` / `onclick`.
 */
const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Namespaces written by common editors. Their elements are inert metadata the
 * rasteriser ignores, so they are accepted instead of failing every file that
 * came out of Inkscape or Illustrator.
 */
const EDITOR_NAMESPACES = new Set([
  'http://www.inkscape.org/namespaces/inkscape',
  'http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd',
  'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  'http://creativecommons.org/ns#',
  'http://web.resource.org/cc/',
  'http://purl.org/dc/elements/1.1/',
  'http://purl.org/dc/terms/',
  'http://ns.adobe.com/AdobeIllustrator/10.0/',
  'http://ns.adobe.com/Extensibility/1.0/',
  'http://ns.adobe.com/AdobeSVGViewerExtensions/3.0/',
  'http://ns.adobe.com/Graphs/1.0/',
  'http://ns.adobe.com/SaveForWeb/1.0/',
  'http://ns.adobe.com/Variables/1.0/',
  'http://www.bohemiancoding.com/sketch/ns',
  'http://www.serif.com/',
  'http://www.figma.com/figma/ns',
]);

const ALLOWED_ELEMENTS = new Set([
  'svg',
  'g',
  'defs',
  'symbol',
  'use',
  'switch',
  'a',
  'image',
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
/**
 * Elements the rasteriser has to draw after every <use> is expanded. A few
 * levels of nested <use> fit under MAX_NODES yet expand exponentially.
 */
export const MAX_EXPANDED_NODES = 100_000;
const MAX_EMBEDDED_IMAGES = 32;

const FORBIDDEN_CSS =
  /@import|expression\s*\(|behaviou?r\s*:|-moz-binding|\b(?:image|image-set|cross-fade|element|src)\s*\(|javascript:/i;
const URL_FUNCTION = /url\(\s*(['"]?)\s*([^)]*)/gi;
const DATA_IMAGE_URI =
  /^data:image\/(?:png|jpe?g|gif|webp);base64,([a-z0-9+/\s]*={0,2})$/i;
const DOCTYPE =
  /^<!DOCTYPE\s+svg(?:\s+PUBLIC\s+(?:"[^"]*"|'[^']*')\s+(?:"[^"]*"|'[^']*')|\s+SYSTEM\s+(?:"[^"]*"|'[^']*'))?\s*>/i;
const SAFE_LINK = /^(?:#|https?:|mailto:)/i;

export const UNSAFE_SVG_MESSAGE =
  'SVG contains unsafe or unsupported content (scripts, event handlers, or external references)';

export interface SvgSafetyReport {
  /** Decoded `data:image/...;base64,` payloads found in <image> elements. */
  embeddedImages: Buffer[];
  /** Elements to draw once every <use> is expanded. */
  expandedNodes: number;
  /**
   * Size the root element declares, in CSS px, when it can be told from its
   * width/height/viewBox. The rasteriser silently turns an out-of-range size
   * (width="1e9") into a 1x1 image, so it cannot be trusted to report it.
   */
  declaredSize: { width: number | null; height: number | null };
}

type XmlNode = Record<string, unknown>;
type Scope = ReadonlyMap<string, string>;

interface Shape {
  id?: string;
  useTarget?: string;
  children: Shape[];
}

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
  const decoded = normalise(css);
  // CSS escapes (`u\72l(`, `@\69mport`) are resolved by the rasteriser's CSS
  // parser but invisible to a regex, and no legitimate icon needs one.
  if (decoded.includes('\\')) reject('css escape');
  if (/\/\*(?![\s\S]*?\*\/)/.test(decoded)) reject('unterminated css comment');
  // Comments vanish before tokenising, so `@/**/import` is `@import`.
  const text = decoded.replace(/\/\*[\s\S]*?\*\//g, '');

  if (FORBIDDEN_CSS.test(text)) reject('forbidden css');

  for (const match of text.matchAll(URL_FUNCTION)) {
    if (!match[2].startsWith('#')) reject('external url()');
  }
}

function splitName(qname: string): { prefix: string; local: string } {
  const at = qname.indexOf(':');
  return at === -1
    ? { prefix: '', local: qname }
    : { prefix: qname.slice(0, at), local: qname.slice(at + 1) };
}

function extendScope(scope: Scope, attrs: Record<string, unknown>): Scope {
  let next: Map<string, string> | undefined;
  for (const [key, value] of Object.entries(attrs)) {
    const name = key.slice(2);
    if (name !== 'xmlns' && !name.startsWith('xmlns:')) continue;
    next ??= new Map(scope);
    next.set(
      name === 'xmlns' ? '' : name.slice('xmlns:'.length),
      typeof value === 'string' ? value : '',
    );
  }
  return next ?? scope;
}

const PX_PER_UNIT: Record<string, number> = {
  '': 1,
  px: 1,
  pt: 4 / 3,
  pc: 16,
  mm: 96 / 25.4,
  cm: 96 / 2.54,
  q: 96 / 101.6,
  in: 96,
};

function lengthToPx(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match =
    /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([a-z%]*)\s*$/i.exec(value);
  if (!match) return null;
  const factor = PX_PER_UNIT[match[2].toLowerCase()];
  return factor === undefined ? null : Number(match[1]) * factor;
}

function declaredSizeOf(root: Record<string, unknown>): {
  width: number | null;
  height: number | null;
} {
  const box = (typeof root['@_viewBox'] === 'string' ? root['@_viewBox'] : '')
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  const viewBox = box.length === 4 && box.every(Number.isFinite) ? box : null;
  return {
    width: lengthToPx(root['@_width']) ?? viewBox?.[2] ?? null,
    height: lengthToPx(root['@_height']) ?? viewBox?.[3] ?? null,
  };
}

function decodeDataImage(value: string): Buffer {
  const match = DATA_IMAGE_URI.exec(value);
  if (!match) reject('image href');
  const payload = match[1].replace(/\s+/g, '');
  if (payload.length % 4 !== 0) reject('bad base64');
  return Buffer.from(payload, 'base64');
}

function assertSafeAttribute(
  element: string,
  qname: string,
  rawValue: unknown,
  scope: Scope,
  report: SvgSafetyReport,
): { href?: string } {
  const { prefix, local } = splitName(qname);
  const lower = local.toLowerCase();
  const raw = typeof rawValue === 'string' ? rawValue : '';

  if (qname === 'xmlns' || prefix === 'xmlns') return {};
  if (lower.startsWith('on')) reject('event handler');
  if (qname.toLowerCase() === 'xml:base') reject('xml:base');

  // Attributes owned by an editor namespace are never read by the rasteriser
  // (and Inkscape writes Windows paths with backslashes into them).
  if (prefix && EDITOR_NAMESPACES.has(scope.get(prefix) ?? '')) return {};

  if (lower === 'href') {
    const value = normalise(raw);
    if (element === 'a' && SAFE_LINK.test(value)) return {};
    if (element === 'image') {
      if (report.embeddedImages.length >= MAX_EMBEDDED_IMAGES) {
        reject('too many embedded images');
      }
      report.embeddedImages.push(decodeDataImage(raw.trim()));
      return {};
    }
    if (!value.startsWith('#')) reject('external href');
    return { href: value.slice(1) };
  }

  // Presentation attributes are CSS values, so they get the CSS rules too.
  assertSafeCss(raw);
  return {};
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

interface WalkState {
  nodes: number;
  report: SvgSafetyReport;
  ids: Map<string, Shape>;
}

function walk(
  nodes: unknown,
  depth: number,
  scope: Scope,
  inMetadata: boolean,
  state: WalkState,
  siblings: Shape[],
): void {
  if (depth > MAX_DEPTH) reject('too deep');
  if (!Array.isArray(nodes)) return;

  for (const node of nodes as XmlNode[]) {
    const tag = Object.keys(node).find(
      (k) => k !== ':@' && k !== '#text' && k !== '#comment' && k[0] !== '?',
    );
    if (tag === undefined) continue;
    if (++state.nodes > MAX_NODES) reject('too many nodes');

    const attrs = (node[':@'] ?? {}) as Record<string, unknown>;
    const elementScope = extendScope(scope, attrs);
    const { prefix, local } = splitName(tag);
    if (prefix !== '' && !elementScope.has(prefix)) reject('unbound prefix');
    // No default namespace at all is treated as SVG; the rasteriser refuses
    // such files itself.
    const namespace = elementScope.get(prefix) ?? SVG_NS;

    const isSvg = namespace === SVG_NS;
    if (isSvg) {
      if (!ALLOWED_ELEMENTS.has(local)) reject(`element <${local}>`);
    } else if (!EDITOR_NAMESPACES.has(namespace) && !inMetadata) {
      reject(`namespace ${namespace}`);
    }

    const shape: Shape = { children: [] };
    for (const [attr, value] of Object.entries(attrs)) {
      const { href } = assertSafeAttribute(
        isSvg ? local : '',
        attr.slice(2),
        value,
        elementScope,
        state.report,
      );
      if (isSvg && local === 'use' && href !== undefined) {
        shape.useTarget = href;
      }
      if (attr === '@_id' && typeof value === 'string') shape.id = value;
    }
    if (shape.id !== undefined) state.ids.set(shape.id, shape);
    siblings.push(shape);

    if (isSvg && local === 'style') assertSafeCss(textOf(node[tag]));
    walk(
      node[tag],
      depth + 1,
      elementScope,
      inMetadata || (isSvg && local === 'metadata'),
      state,
      shape.children,
    );
  }
}

/** Elements drawn once every <use> is replaced by the subtree it points to. */
function expandedSize(
  shape: Shape,
  ids: Map<string, Shape>,
  memo: Map<Shape, number>,
  visiting: Set<Shape>,
): number {
  const known = memo.get(shape);
  if (known !== undefined) return known;
  if (visiting.has(shape)) reject('<use> cycle');
  visiting.add(shape);

  let size = 1;
  if (shape.useTarget !== undefined) {
    const target = ids.get(shape.useTarget);
    if (target) size += expandedSize(target, ids, memo, visiting);
  }
  for (const child of shape.children) {
    size += expandedSize(child, ids, memo, visiting);
    if (size > MAX_EXPANDED_NODES) reject('<use> fan-out');
  }
  if (size > MAX_EXPANDED_NODES) reject('<use> fan-out');

  visiting.delete(shape);
  memo.set(shape, size);
  return size;
}

/**
 * Declarations other than a bare `<!DOCTYPE svg ...>` enable XXE and
 * billion-laughs expansion. Comments and CDATA are blanked first, so the text
 * `<!DOCTYPE` inside either is not mistaken for a declaration.
 */
function assertNoDangerousDeclarations(svg: string): void {
  const blanked = svg.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, ' ');
  const bang = blanked.indexOf('<!');
  if (bang === -1) return;

  const doctype = DOCTYPE.exec(blanked.slice(bang));
  if (!doctype) reject('doctype/entity');
  if (blanked.slice(0, bang).includes('<svg')) reject('late doctype');
  if (blanked.indexOf('<!', bang + doctype[0].length) !== -1) {
    reject('second declaration');
  }
}

export function assertSvgIsSafe(svg: string): SvgSafetyReport {
  if (XMLValidator.validate(svg) !== true) reject('malformed xml');
  assertNoDangerousDeclarations(svg);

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
  if (roots.length !== 1) reject('root must be <svg>');
  const rootTag = Object.keys(roots[0]).find((k) => k !== ':@');
  if (!rootTag || splitName(rootTag).local !== 'svg') {
    reject('root must be <svg>');
  }

  const state: WalkState = {
    nodes: 0,
    report: {
      embeddedImages: [],
      expandedNodes: 0,
      declaredSize: declaredSizeOf(
        (roots[0][':@'] ?? {}) as Record<string, unknown>,
      ),
    },
    ids: new Map(),
  };
  const top: Shape[] = [];
  walk(tree, 0, new Map(), false, state, top);

  const memo = new Map<Shape, number>();
  const visiting = new Set<Shape>();
  state.report.expandedNodes = top.reduce(
    (sum, shape) => sum + expandedSize(shape, state.ids, memo, visiting),
    0,
  );
  return state.report;
}
