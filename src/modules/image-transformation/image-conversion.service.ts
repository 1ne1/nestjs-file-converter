import {
  BadRequestException,
  Injectable,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import sharp from 'sharp';

import { ConfigService } from '@/core/config/config.service';
import { ConcurrencyGate } from '@/core/jobs/concurrency-gate';

import {
  ImageFormat,
  RasterFormat,
  SUPPORTED_DIRECTIONS,
} from './image-format.types';
import { SvgRasteriserService } from './svg-rasteriser.service';
import { assertSvgIsSafe } from './svg-safety';

export interface ConvertImageParams {
  buffer: Buffer;
  extFormat: ImageFormat;
  targetFormat: RasterFormat;
  quality?: number;
  width?: number;
  height?: number;
  background?: string;
}

@Injectable()
export class ImageConversionService {
  /** Decoded rasters are large; bound how many are in memory at once. */
  private readonly rasterGate: ConcurrencyGate;

  constructor(
    private readonly config: ConfigService,
    private readonly svgRasteriser: SvgRasteriserService,
  ) {
    this.rasterGate = new ConcurrencyGate(
      config.get('IMAGE_CONVERT_CONCURRENCY') ?? 4,
      config.get('CONVERT_QUEUE_LIMIT') ?? 32,
    );
  }

  async convert(params: ConvertImageParams): Promise<Buffer> {
    const { buffer, extFormat } = params;
    const background = params.background ?? '#ffffff';

    const sizeLimit = this.getSizeLimit(extFormat);
    if (buffer.length > sizeLimit) {
      throw new PayloadTooLargeException(
        `File exceeds the ${extFormat} size limit of ${sizeLimit} bytes`,
      );
    }

    if (extFormat === 'svg') {
      return this.convertSvg(params, background);
    }

    // Queue time is spent here, before the conversion timeout starts.
    await this.rasterGate.acquire();
    try {
      return await this.convertRaster(params, background);
    } finally {
      this.rasterGate.release();
    }
  }

  private async convertRaster(
    params: ConvertImageParams,
    background: string,
  ): Promise<Buffer> {
    const { buffer, extFormat, targetFormat, quality } = params;
    const limitInputPixels = this.getInputPixelLimit();

    let metadata: sharp.Metadata;
    try {
      metadata = await sharp(buffer, { limitInputPixels }).metadata();
    } catch {
      throw new BadRequestException('Invalid or corrupted image file');
    }

    const contentFormat = toImageFormat(metadata.format);
    if (contentFormat !== extFormat) {
      throw new BadRequestException(
        'File content does not match its extension',
      );
    }

    if (!SUPPORTED_DIRECTIONS[contentFormat].includes(targetFormat)) {
      throw new BadRequestException(
        `Unsupported conversion: ${contentFormat} -> ${targetFormat}`,
      );
    }

    if (metadata.width * metadata.height > limitInputPixels) {
      throw new PayloadTooLargeException(
        'Image dimensions exceed the maximum allowed size',
      );
    }

    let pipeline = sharp(buffer, { limitInputPixels }).timeout({
      seconds: this.config.get('CONVERT_TIMEOUT_SECONDS'),
    });

    try {
      // Metadata is stripped on output, so bake the EXIF orientation in.
      pipeline = pipeline.rotate();
      if (targetFormat === 'jpeg') {
        pipeline = pipeline.flatten({ background });
      }
    } catch {
      throw new BadRequestException('Invalid conversion parameters');
    }

    try {
      return targetFormat === 'png'
        ? await pipeline.png().toBuffer()
        : await pipeline.jpeg({ quality }).toBuffer();
    } catch {
      throw new BadRequestException('Failed to convert image');
    }
  }

  /**
   * SVG is validated here, then rasterised in a killable child process (see
   * SvgRasteriserService for why sharp's own timeout is not enough).
   */
  private async convertSvg(
    params: ConvertImageParams,
    background: string,
  ): Promise<Buffer> {
    const { buffer, targetFormat } = params;
    if (!SUPPORTED_DIRECTIONS.svg.includes(targetFormat)) {
      throw new BadRequestException(
        `Unsupported conversion: svg -> ${targetFormat}`,
      );
    }

    const report = assertSvgIsSafe(buffer.toString('utf-8'));

    const maxWidth = this.config.get('IMAGE_MAX_RASTER_WIDTH');
    const maxHeight = this.config.get('IMAGE_MAX_RASTER_HEIGHT');
    const { width, height } = report.declaredSize;
    if ((width ?? 0) > maxWidth || (height ?? 0) > maxHeight) {
      throw new BadRequestException(
        `SVG dimensions exceed the maximum of ${maxWidth}x${maxHeight}`,
      );
    }

    return this.svgRasteriser.render({
      svg: buffer,
      embeddedImages: report.embeddedImages,
      targetFormat,
      quality: params.quality,
      width: params.width,
      height: params.height,
      background,
      maxWidth,
      maxHeight,
      defaultWidth: this.config.get('IMAGE_DEFAULT_RASTER_WIDTH'),
      defaultHeight: this.config.get('IMAGE_DEFAULT_RASTER_HEIGHT'),
      timeoutSeconds: this.config.get('CONVERT_TIMEOUT_SECONDS'),
    });
  }

  /** Decoded-pixel ceiling: the largest raster we are willing to produce. */
  private getInputPixelLimit(): number {
    return (
      this.config.get('IMAGE_MAX_RASTER_WIDTH') *
      this.config.get('IMAGE_MAX_RASTER_HEIGHT')
    );
  }

  getSizeLimit(format: ImageFormat): number {
    if (format === 'png') return this.config.get('IMAGE_MAX_SIZE_PNG_BYTES');
    if (format === 'jpeg') return this.config.get('IMAGE_MAX_SIZE_JPEG_BYTES');
    return this.config.get('IMAGE_MAX_SIZE_SVG_BYTES');
  }
}

function toImageFormat(format: string): ImageFormat {
  if (format === 'png' || format === 'jpeg' || format === 'svg') {
    return format;
  }
  throw new UnsupportedMediaTypeException(
    `Unsupported image content: ${format}`,
  );
}
