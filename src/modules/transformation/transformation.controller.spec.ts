import {
  BadRequestException,
  ForbiddenException,
  PayloadTooLargeException,
} from '@nestjs/common';

import type { AuthenticatedRequest } from '@/core/auth/jwt-auth.guard';

import { TransformationController } from './transformation.controller';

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
    filename = 'input.csv',
    toBuffer = jest.fn().mockResolvedValue(Buffer.from('csv-content')),
    fields = { targetFormat: multipartField('json') },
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

describe('TransformationController', () => {
  let controller: TransformationController;
  let registry: { listFormats: jest.Mock };
  let conversion: { convert: jest.Mock };
  let config: { get: jest.Mock };
  let history: { record: jest.Mock };
  let rbac: { hasPermission: jest.Mock };

  beforeEach(() => {
    registry = { listFormats: jest.fn() };
    conversion = {
      convert: jest.fn().mockResolvedValue(Buffer.from('json-output')),
    };
    config = { get: jest.fn().mockReturnValue(1024 * 1024) };
    history = { record: jest.fn().mockResolvedValue(true) };
    rbac = { hasPermission: jest.fn().mockResolvedValue(true) };

    controller = new TransformationController(
      registry as never,
      conversion as never,
      config as never,
      history as never,
      rbac as never,
    );
  });

  it('delegates listFormats to the registry', () => {
    registry.listFormats.mockReturnValue(['direction']);
    expect(controller.listFormats()).toEqual(['direction']);
    expect(registry.listFormats).toHaveBeenCalled();
  });

  describe('convert', () => {
    it('throws BadRequestException when no file is present', async () => {
      const req = buildRequest({ fileResolved: false });
      const res = buildReply();

      await expect(
        controller.convert(req as never, res as never),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects conversions where source and target formats are equal', async () => {
      const req = buildRequest({
        fields: { targetFormat: multipartField('csv') },
      });
      const res = buildReply();

      await expect(
        controller.convert(req as never, res as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(conversion.convert).not.toHaveBeenCalled();
    });

    it('converts the file, records history without a saved file, and sets headers', async () => {
      const req = buildRequest();
      const res = buildReply();

      const output = await controller.convert(req as never, res as never);

      expect(output).toEqual(Buffer.from('json-output'));
      expect(conversion.convert).toHaveBeenCalledWith(
        'csv',
        'json',
        Buffer.from('csv-content'),
      );
      expect(history.record).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          type: 'FILE',
          sourceFormat: 'csv',
          targetFormat: 'json',
          status: 'SUCCESS',
          fileSize: Buffer.from('csv-content').length,
          durationMs: expect.any(Number),
          save: undefined,
        }),
      );
      expect(res.header).toHaveBeenCalledWith(
        'Content-Type',
        'application/json',
      );
      expect(res.header).toHaveBeenCalledWith(
        'Content-Disposition',
        'attachment; filename="converted.json"',
      );
    });

    it('forbids save=true without the transformations@save permission', async () => {
      rbac.hasPermission.mockResolvedValue(false);
      const req = buildRequest({
        fields: {
          targetFormat: multipartField('json'),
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

    it('records history with the saved file when save=true', async () => {
      const req = buildRequest({
        fields: {
          targetFormat: multipartField('json'),
          save: multipartField('true'),
        },
      });
      const res = buildReply();

      await controller.convert(req as never, res as never);

      expect(history.record).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'SUCCESS',
          save: {
            buffer: Buffer.from('json-output'),
            contentType: 'application/json',
            extension: 'json',
          },
        }),
      );
    });

    it('tells the client when a requested save could not be queued', async () => {
      history.record.mockResolvedValue(false);
      const withSave = buildRequest({
        fields: {
          targetFormat: multipartField('json'),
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

    it('rethrows other toBuffer errors unchanged', async () => {
      const req = buildRequest({
        toBuffer: jest.fn().mockRejectedValue(new Error('stream error')),
      });
      const res = buildReply();

      await expect(
        controller.convert(req as never, res as never),
      ).rejects.toThrow('stream error');
    });

    it('rejects a file larger than the configured size limit', async () => {
      config.get.mockReturnValue(1);
      const req = buildRequest();
      const res = buildReply();

      await expect(
        controller.convert(req as never, res as never),
      ).rejects.toBeInstanceOf(PayloadTooLargeException);
      expect(conversion.convert).not.toHaveBeenCalled();
    });

    it('records an ERROR history entry and rethrows when conversion fails', async () => {
      const conversionError = new BadRequestException('Invalid CSV syntax');
      conversion.convert.mockRejectedValue(conversionError);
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
