import {
  BadRequestException,
  ForbiddenException,
  PayloadTooLargeException,
} from '@nestjs/common';

import type { AuthenticatedRequest } from '@/core/auth/jwt-auth.guard';

import { ImageTransformationController } from './image-transformation.controller';

function multipartField(value: string) {
  return { type: 'field' as const, value };
}

function buildRequest(
  overrides: Partial<{
    filename: string;
    toBuffer: jest.Mock;
    fields: Record<string, unknown>;
    fileResolved: boolean;
  }> = {},
) {
  const {
    filename = 'input.png',
    toBuffer = jest.fn().mockResolvedValue(Buffer.from('png-content')),
    fields = { targetFormat: multipartField('jpeg') },
    fileResolved = true,
  } = overrides;

  // Fields follow the file, as they do for a client that appends them last.
  // eslint-disable-next-line @typescript-eslint/require-await
  async function* parts() {
    if (fileResolved) {
      yield {
        type: 'file' as const,
        filename,
        file: (async function* () {
          yield await toBuffer();
        })(),
      };
    }
    for (const [fieldname, field] of Object.entries(fields)) {
      yield { ...(field as object), fieldname };
    }
  }

  return {
    parts,
    user: { id: 'user-1', email: 'user1@example.com' },
  } as unknown as AuthenticatedRequest;
}

function buildReply() {
  return { header: jest.fn(), status: jest.fn() } as unknown as {
    header: jest.Mock;
    status: jest.Mock;
  };
}

describe('ImageTransformationController', () => {
  let controller: ImageTransformationController;
  let imageConversion: { convert: jest.Mock; getSizeLimit: jest.Mock };
  let history: { record: jest.Mock };
  let rbac: { hasPermission: jest.Mock };

  beforeEach(() => {
    imageConversion = {
      convert: jest.fn().mockResolvedValue(Buffer.from('jpeg-output')),
      getSizeLimit: jest.fn().mockReturnValue(1024 * 1024),
    };
    history = { record: jest.fn().mockResolvedValue(true) };
    rbac = { hasPermission: jest.fn().mockResolvedValue(true) };

    controller = new ImageTransformationController(
      imageConversion as never,
      history as never,
      rbac as never,
    );
  });

  it('builds the format list from SUPPORTED_DIRECTIONS', () => {
    expect(controller.listFormats()).toEqual([
      { source: 'png', target: ['jpeg'] },
      { source: 'jpeg', target: ['png'] },
      { source: 'svg', target: ['png', 'jpeg'] },
    ]);
  });

  describe('convert', () => {
    it('throws BadRequestException when no file is present', async () => {
      const req = buildRequest({ fileResolved: false });
      const res = buildReply();

      await expect(
        controller.convert(req as never, res as never),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('tells the client when a requested save could not be queued', async () => {
      history.record.mockResolvedValue(false);
      const withSave = buildRequest({
        fields: {
          targetFormat: multipartField('jpeg'),
          save: multipartField('true'),
        },
      });
      const res = buildReply();

      await controller.convert(withSave as never, res as never);

      expect(res.header).toHaveBeenCalledWith('X-Save-Accepted', 'false');
    });

    it('sends no X-Save-Accepted header when saving was not requested or worked', async () => {
      const res = buildReply();
      await controller.convert(buildRequest() as never, res as never);
      expect(res.header).not.toHaveBeenCalledWith(
        'X-Save-Accepted',
        expect.anything(),
      );
    });

    it('maps FST_REQ_FILE_TOO_LARGE to PayloadTooLargeException', async () => {
      const req = buildRequest({
        toBuffer: jest
          .fn()
          .mockRejectedValue({ code: 'FST_REQ_FILE_TOO_LARGE' }),
      });
      const res = buildReply();

      await expect(
        controller.convert(req as never, res as never),
      ).rejects.toBeInstanceOf(PayloadTooLargeException);
    });

    it('rejects targetFormat=svg before calling the conversion service', async () => {
      const req = buildRequest({
        fields: { targetFormat: multipartField('svg') },
      });
      const res = buildReply();

      await expect(
        controller.convert(req as never, res as never),
      ).rejects.toThrow('Converting to SVG (vectorization) is not supported');
      expect(imageConversion.convert).not.toHaveBeenCalled();
    });

    it('converts with no optional fields, defaults save to false, and sets headers', async () => {
      const req = buildRequest();
      const res = buildReply();

      const output = await controller.convert(req as never, res as never);

      expect(output).toEqual(Buffer.from('jpeg-output'));
      expect(imageConversion.convert).toHaveBeenCalledWith({
        buffer: Buffer.from('png-content'),
        extFormat: 'png',
        targetFormat: 'jpeg',
        quality: undefined,
        width: undefined,
        height: undefined,
        background: undefined,
      });
      expect(history.record).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          type: 'IMAGE',
          sourceFormat: 'png',
          targetFormat: 'jpeg',
          status: 'SUCCESS',
          save: undefined,
        }),
      );
      expect(res.header).toHaveBeenCalledWith('Content-Type', 'image/jpeg');
      expect(res.header).toHaveBeenCalledWith(
        'Content-Disposition',
        'attachment; filename="converted.jpg"',
      );
    });

    it('parses optional quality/width/height/background and passes save through', async () => {
      const req = buildRequest({
        fields: {
          targetFormat: multipartField('jpeg'),
          quality: multipartField('80'),
          width: multipartField('200'),
          height: multipartField('150'),
          background: multipartField('#ffffff'),
          save: multipartField('true'),
        },
      });
      const res = buildReply();

      await controller.convert(req as never, res as never);

      expect(imageConversion.convert).toHaveBeenCalledWith({
        buffer: Buffer.from('png-content'),
        extFormat: 'png',
        targetFormat: 'jpeg',
        quality: 80,
        width: 200,
        height: 150,
        background: '#ffffff',
      });
      expect(history.record).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'SUCCESS',
          save: {
            buffer: Buffer.from('jpeg-output'),
            contentType: 'image/jpeg',
            extension: 'jpg',
          },
        }),
      );
    });

    it('forbids save=true without the transformations@save permission', async () => {
      rbac.hasPermission.mockResolvedValue(false);
      const req = buildRequest({
        fields: {
          targetFormat: multipartField('jpeg'),
          save: multipartField('true'),
        },
      });

      await expect(
        controller.convert(req as never, buildReply() as never),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(rbac.hasPermission).toHaveBeenCalledWith(
        'user-1',
        'transformations@save',
      );
    });

    it('records an ERROR history entry and rethrows when conversion fails', async () => {
      const conversionError = new BadRequestException(
        'Invalid or corrupted image file',
      );
      imageConversion.convert.mockRejectedValue(conversionError);
      const req = buildRequest();
      const res = buildReply();

      await expect(controller.convert(req as never, res as never)).rejects.toBe(
        conversionError,
      );

      expect(history.record).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'ERROR',
          errorCode: 'BadRequestException',
        }),
      );
    });
  });
});
