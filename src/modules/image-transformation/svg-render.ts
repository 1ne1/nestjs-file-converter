import sharp from 'sharp';

/**
 * The part of an SVG conversion that touches the rasteriser. It runs in a
 * short-lived child process (see svg-rasteriser.service.ts) because sharp's
 * `timeout()` is only checked between libvips tiles: a single filter primitive
 * (feMorphology, feTurbulence, a chain of blurs) kept a thread busy for
 * 20-90 seconds against a 2 second timeout. Only killing the process is a
 * real deadline.
 */
export interface SvgRenderRequest {
  svg: Uint8Array;
  /** Payloads of `data:image/...` <image> elements, vetted before drawing. */
  embeddedImages: Uint8Array[];
  targetFormat: 'png' | 'jpeg';
  quality?: number;
  width?: number;
  height?: number;
  background: string;
  maxWidth: number;
  maxHeight: number;
  defaultWidth: number;
  defaultHeight: number;
  timeoutSeconds: number;
}

/** A failure the client caused; `status` is the HTTP status to answer with. */
export class SvgRenderError extends Error {
  constructor(
    readonly status: 400 | 413,
    message: string,
  ) {
    super(message);
  }
}

const EMBEDDED_FORMATS = new Set(['png', 'jpeg', 'gif', 'webp']);

export async function renderSvg(request: SvgRenderRequest): Promise<Buffer> {
  const maxPixels = request.maxWidth * request.maxHeight;

  for (const image of request.embeddedImages) {
    await assertEmbeddedImageIsSane(image, maxPixels);
  }

  const svg = Buffer.from(request.svg);
  let metadata: sharp.Metadata;
  try {
    // Only the header is read here; the size is judged below, before any
    // pixel is drawn, so an absurd intrinsic size is a 400 and not an OOM.
    metadata = await sharp(svg, { limitInputPixels: false }).metadata();
  } catch {
    throw new SvgRenderError(400, 'Invalid or corrupted image file');
  }
  if (metadata.format !== 'svg') {
    throw new SvgRenderError(400, 'File content does not match its extension');
  }
  if (
    !metadata.width ||
    !metadata.height ||
    metadata.width > request.maxWidth ||
    metadata.height > request.maxHeight
  ) {
    throw new SvgRenderError(
      400,
      `SVG dimensions ${metadata.width}x${metadata.height} exceed the maximum of ${request.maxWidth}x${request.maxHeight}`,
    );
  }

  const { width, height } = resolveDimensions(request, metadata);

  let pipeline: sharp.Sharp;
  try {
    pipeline = sharp(svg, { limitInputPixels: maxPixels })
      .timeout({ seconds: request.timeoutSeconds })
      .resize(width, height, { fit: 'contain', background: request.background })
      .flatten({ background: request.background });
  } catch {
    throw new SvgRenderError(400, 'Invalid conversion parameters');
  }

  try {
    return request.targetFormat === 'png'
      ? await pipeline.png().toBuffer()
      : await pipeline.jpeg({ quality: request.quality }).toBuffer();
  } catch {
    throw new SvgRenderError(400, 'Failed to convert image');
  }
}

async function assertEmbeddedImageIsSane(
  image: Uint8Array,
  maxPixels: number,
): Promise<void> {
  let metadata: sharp.Metadata;
  try {
    metadata = await sharp(Buffer.from(image), {
      limitInputPixels: maxPixels,
    }).metadata();
  } catch {
    throw new SvgRenderError(400, 'SVG embeds an invalid or oversized image');
  }
  if (!metadata.format || !EMBEDDED_FORMATS.has(metadata.format)) {
    throw new SvgRenderError(400, 'SVG embeds an unsupported image');
  }
  if ((metadata.pages ?? 1) > 1) {
    throw new SvgRenderError(400, 'SVG embeds an animated image');
  }
}

function resolveDimensions(
  request: SvgRenderRequest,
  metadata: sharp.Metadata,
): { width: number; height: number } {
  const { width, height, maxWidth, maxHeight } = request;

  if (width !== undefined || height !== undefined) {
    const resolvedWidth = width ?? Math.min(metadata.width, maxWidth);
    const resolvedHeight = height ?? Math.min(metadata.height, maxHeight);

    if (resolvedWidth > maxWidth || resolvedHeight > maxHeight) {
      throw new SvgRenderError(
        400,
        `Requested dimensions exceed the maximum of ${maxWidth}x${maxHeight}`,
      );
    }
    return { width: resolvedWidth, height: resolvedHeight };
  }

  return {
    width: Math.min(metadata.width || request.defaultWidth, maxWidth),
    height: Math.min(metadata.height || request.defaultHeight, maxHeight),
  };
}
