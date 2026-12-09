import sharp from 'sharp';

import { ConfigService } from '@/core/config/config.service';

import { ImageConversionService } from './image-conversion.service';
import { renderSvg } from './svg-render';
import type { SvgRasteriserService } from './svg-rasteriser.service';

describe('ImageConversionService', () => {
  let configValues: Record<string, unknown>;
  let config: ConfigService;
  let service: ImageConversionService;

  const redPng = () =>
    sharp({
      create: {
        width: 10,
        height: 10,
        channels: 3,
        background: { r: 255, g: 0, b: 0 },
      },
    })
      .png()
      .toBuffer();

  const blueJpeg = () =>
    sharp({
      create: {
        width: 12,
        height: 12,
        channels: 3,
        background: { r: 0, g: 0, b: 255 },
      },
    })
      .jpeg()
      .toBuffer();

  const svg = (extra = '') =>
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="30">${extra}<rect width="20" height="30" fill="blue"/></svg>`,
    );

  beforeEach(() => {
    configValues = {
      IMAGE_MAX_SIZE_PNG_BYTES: 5 * 1024 * 1024,
      IMAGE_MAX_SIZE_JPEG_BYTES: 5 * 1024 * 1024,
      IMAGE_MAX_SIZE_SVG_BYTES: 5 * 1024 * 1024,
      IMAGE_MAX_RASTER_WIDTH: 4096,
      IMAGE_MAX_RASTER_HEIGHT: 4096,
      IMAGE_DEFAULT_RASTER_WIDTH: 800,
      IMAGE_DEFAULT_RASTER_HEIGHT: 600,
      CONVERT_TIMEOUT_SECONDS: 30,
    };
    config = {
      get: (key: string) => configValues[key],
    } as unknown as ConfigService;
    // Same render function the child process runs, minus the process: the
    // real child (kill on timeout, queueing) is covered by its own spec and
    // by the e2e suite.
    const rasteriser = { render: renderSvg } as unknown as SvgRasteriserService;
    service = new ImageConversionService(config, rasteriser);
  });

  it('converts png to jpeg', async () => {
    const output = await service.convert({
      buffer: await redPng(),
      extFormat: 'png',
      targetFormat: 'jpeg',
    });

    const metadata = await sharp(output).metadata();
    expect(metadata.format).toBe('jpeg');
  });

  it('bakes the EXIF orientation into the pixels (#30)', async () => {
    // 10 wide x 20 tall, tagged "rotate 90 degrees": upright it is 20 x 10.
    const sideways = await sharp({
      create: {
        width: 10,
        height: 20,
        channels: 3,
        background: { r: 0, g: 128, b: 0 },
      },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();

    const output = await service.convert({
      buffer: sideways,
      extFormat: 'jpeg',
      targetFormat: 'png',
    });

    const metadata = await sharp(output).metadata();
    expect([metadata.width, metadata.height]).toEqual([20, 10]);
  });

  it('converts jpeg to png', async () => {
    const output = await service.convert({
      buffer: await blueJpeg(),
      extFormat: 'jpeg',
      targetFormat: 'png',
    });

    const metadata = await sharp(output).metadata();
    expect(metadata.format).toBe('png');
  });

  it('rasterizes svg to png using the intrinsic size when no dimensions are given', async () => {
    const output = await service.convert({
      buffer: svg(),
      extFormat: 'svg',
      targetFormat: 'png',
    });

    const metadata = await sharp(output).metadata();
    expect(metadata.format).toBe('png');
    expect(metadata.width).toBe(20);
    expect(metadata.height).toBe(30);
  });

  it('rasterizes svg to jpeg using explicit width and height', async () => {
    const output = await service.convert({
      buffer: svg(),
      extFormat: 'svg',
      targetFormat: 'jpeg',
      width: 50,
      height: 40,
    });

    const metadata = await sharp(output).metadata();
    expect(metadata.format).toBe('jpeg');
    expect(metadata.width).toBe(50);
    expect(metadata.height).toBe(40);
  });

  it('keeps the output within the configured maximum when only one dimension is given', async () => {
    configValues.IMAGE_MAX_RASTER_WIDTH = 100;
    configValues.IMAGE_MAX_RASTER_HEIGHT = 100;

    const output = await service.convert({
      buffer: svg(),
      extFormat: 'svg',
      targetFormat: 'png',
      width: 40,
    });

    const metadata = await sharp(output).metadata();
    expect(metadata.width).toBe(40);
    expect(metadata.height).toBe(30);
  });

  it('rejects when requested dimensions exceed the configured maximum', async () => {
    configValues.IMAGE_MAX_RASTER_WIDTH = 100;
    configValues.IMAGE_MAX_RASTER_HEIGHT = 100;

    await expect(
      service.convert({
        buffer: svg(),
        extFormat: 'svg',
        targetFormat: 'png',
        width: 500,
        height: 50,
      }),
    ).rejects.toMatchObject({
      message: 'Requested dimensions exceed the maximum of 100x100',
    });
  });

  it('rejects an svg whose intrinsic size exceeds the raster limit with 400', async () => {
    configValues.IMAGE_MAX_RASTER_WIDTH = 100;
    configValues.IMAGE_MAX_RASTER_HEIGHT = 100;
    const huge = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="5000" height="50"><rect width="5" height="5"/></svg>',
    );

    await expect(
      service.convert({ buffer: huge, extFormat: 'svg', targetFormat: 'png' }),
    ).rejects.toMatchObject({
      status: 400,
      message: 'SVG dimensions exceed the maximum of 100x100',
    });
  });

  it('still judges a size it could not read from the attributes (em units) after parsing', async () => {
    configValues.IMAGE_MAX_RASTER_WIDTH = 100;
    configValues.IMAGE_MAX_RASTER_HEIGHT = 100;
    const huge = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="500em" height="5em"><rect width="5" height="5"/></svg>',
    );

    await expect(
      service.convert({ buffer: huge, extFormat: 'svg', targetFormat: 'png' }),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/^SVG dimensions \d+x\d+ exceed/),
    });
  });

  it('rejects an svg with an absurd intrinsic size without drawing it', async () => {
    const huge = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="1000000000" height="1000000000"/>',
    );

    await expect(
      service.convert({ buffer: huge, extFormat: 'svg', targetFormat: 'png' }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('rasterizes an svg that embeds a data: png', async () => {
    const dot = (await redPng()).toString('base64');
    const output = await service.convert({
      buffer: svg(
        `<image width="5" height="5" href="data:image/png;base64,${dot}"/>`,
      ),
      extFormat: 'svg',
      targetFormat: 'png',
    });

    expect((await sharp(output).metadata()).format).toBe('png');
  });

  it('rejects an svg embedding bytes that are not the image they claim to be', async () => {
    const lie = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>',
    ).toString('base64');
    await expect(
      service.convert({
        buffer: svg(`<image href="data:image/png;base64,${lie}"/>`),
        extFormat: 'svg',
        targetFormat: 'png',
      }),
    ).rejects.toMatchObject({
      status: 400,
      message: 'SVG embeds an unsupported image',
    });
  });

  it('rejects when the file content does not match its extension', async () => {
    await expect(
      service.convert({
        buffer: await blueJpeg(),
        extFormat: 'png',
        targetFormat: 'jpeg',
      }),
    ).rejects.toMatchObject({
      message: 'File content does not match its extension',
    });
  });

  it('rejects when the source file exceeds its configured size limit', async () => {
    configValues.IMAGE_MAX_SIZE_PNG_BYTES = 5;

    await expect(
      service.convert({
        buffer: await redPng(),
        extFormat: 'png',
        targetFormat: 'jpeg',
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining('exceeds the png size limit'),
    });
  });

  it('rejects an svg containing a script tag', async () => {
    await expect(
      service.convert({
        buffer: svg('<script>alert(1)</script>'),
        extFormat: 'svg',
        targetFormat: 'png',
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining('unsafe or unsupported content'),
    });
  });

  it('rejects corrupted image data', async () => {
    await expect(
      service.convert({
        buffer: Buffer.from('not an image'),
        extFormat: 'png',
        targetFormat: 'jpeg',
      }),
    ).rejects.toMatchObject({
      message: 'Invalid or corrupted image file',
    });
  });

  it('rejects an unsupported conversion direction', async () => {
    await expect(
      service.convert({
        buffer: await redPng(),
        extFormat: 'png',
        targetFormat: 'png' as never,
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining('Unsupported conversion'),
    });
  });

  describe('raster concurrency', () => {
    it('answers 503 conversion_busy instead of piling up when the gate and queue are full', async () => {
      configValues.IMAGE_CONVERT_CONCURRENCY = 1;
      configValues.CONVERT_QUEUE_LIMIT = 0;
      service = new ImageConversionService(config, {
        render: renderSvg,
      } as unknown as SvgRasteriserService);
      const input = await redPng();

      const first = service.convert({
        buffer: input,
        extFormat: 'png',
        targetFormat: 'jpeg',
      } as never);
      await expect(
        service.convert({
          buffer: input,
          extFormat: 'png',
          targetFormat: 'jpeg',
        } as never),
      ).rejects.toMatchObject({ status: 503 });
      await expect(first).resolves.toBeInstanceOf(Buffer);
    });

    it('releases the slot after a failure, so later requests still run', async () => {
      configValues.IMAGE_CONVERT_CONCURRENCY = 1;
      configValues.CONVERT_QUEUE_LIMIT = 0;
      service = new ImageConversionService(config, {
        render: renderSvg,
      } as unknown as SvgRasteriserService);

      await expect(
        service.convert({
          buffer: Buffer.from('not an image'),
          extFormat: 'png',
          targetFormat: 'jpeg',
        } as never),
      ).rejects.toThrow();
      await expect(
        service.convert({
          buffer: await redPng(),
          extFormat: 'png',
          targetFormat: 'jpeg',
        } as never),
      ).resolves.toBeInstanceOf(Buffer);
    });
  });
});
