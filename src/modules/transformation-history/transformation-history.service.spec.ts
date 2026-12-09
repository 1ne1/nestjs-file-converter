import { BadRequestException, NotFoundException } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { PrismaService } from '@/core/database/prisma.service';
import { SignedCursorService } from '@/core/pagination/signed-cursor.service';
import { StorageService } from '@/core/storage/storage.service';
import {
  TransformationStatus,
  TransformationType,
} from '@/generated/prisma/client';

import { TransformationHistoryService } from './transformation-history.service';

describe('TransformationHistoryService', () => {
  let prisma: {
    transformationHistory: {
      create: jest.Mock;
      findMany: jest.Mock;
      findUnique: jest.Mock;
    };
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let storage: { upload: jest.Mock; download: jest.Mock; delete: jest.Mock };
  let config: { get: jest.Mock };
  let cursors: SignedCursorService;
  let service: TransformationHistoryService;

  beforeEach(() => {
    jest.clearAllMocks();

    prisma = {
      transformationHistory: {
        create: jest.fn().mockResolvedValue(undefined),
        findMany: jest.fn(),
        findUnique: jest.fn(),
      },
      $queryRaw: jest.fn().mockResolvedValue([{ status: 'ACTIVE' }]),
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(prisma)),
    };
    storage = {
      upload: jest.fn().mockResolvedValue(undefined),
      download: jest.fn(),
      delete: jest.fn(),
    };
    config = { get: jest.fn().mockReturnValue(90) };
    cursors = new SignedCursorService({
      get: () => 'c'.repeat(32),
    } as never);

    service = new TransformationHistoryService(
      prisma as unknown as PrismaService,
      storage as unknown as StorageService,
      config as unknown as ConfigService,
      cursors,
    );

    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('record', () => {
    const baseParams = {
      userId: 'user-1',
      type: TransformationType.FILE,
      sourceFormat: 'csv',
      targetFormat: 'json',
      status: TransformationStatus.SUCCESS,
      fileSize: 123,
      durationMs: 10,
    };

    it('creates a history row without a fileId when save is omitted', async () => {
      await service.record(baseParams);

      expect(storage.upload).not.toHaveBeenCalled();
      expect(prisma.transformationHistory.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: 'user-1',
          fileId: undefined,
          fileContentType: undefined,
        }),
      });
    });

    it('queues the result in the outbox with the history row when save is provided', async () => {
      await service.record({
        ...baseParams,
        save: {
          buffer: Buffer.from('hello'),
          contentType: 'application/json',
          extension: 'json',
        },
      });

      expect(storage.upload).not.toHaveBeenCalled();
      const { data } = prisma.transformationHistory.create.mock.calls[0][0];
      expect(data.saveState).toBe('PENDING');
      expect(data.fileId).toMatch(/^transformations\/user-1\/.+\.json$/);
      expect(data.fileContentType).toBe('application/json');
      expect(data.saveJob.create).toEqual({
        storageKey: data.fileId,
        contentType: 'application/json',
        payload: new Uint8Array(Buffer.from('hello')),
      });
    });

    it('does not queue a result above the saved-result cap', async () => {
      config.get.mockImplementation((key: string) =>
        key === 'HISTORY_MAX_SAVED_BYTES' ? 3 : 90,
      );

      await service.record({
        ...baseParams,
        save: {
          buffer: Buffer.from('hello'),
          contentType: 'application/json',
          extension: 'json',
        },
      });

      const { data } = prisma.transformationHistory.create.mock.calls[0][0];
      expect(data.saveState).toBe('FAILED');
      expect(data.saveJob).toBeUndefined();
      expect(data.fileId).toBeUndefined();
    });

    it.each(['DELETING', 'DELETED'])(
      'writes nothing for an account that is %s',
      async (status) => {
        prisma.$queryRaw.mockResolvedValue([{ status }]);

        await service.record(baseParams);

        expect(prisma.transformationHistory.create).not.toHaveBeenCalled();
      },
    );

    it('writes nothing when the account row is gone', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      await service.record(baseParams);
      expect(prisma.transformationHistory.create).not.toHaveBeenCalled();
    });

    it('reports success with true', async () => {
      await expect(service.record(baseParams)).resolves.toBe(true);
    });

    it('swallows a Prisma failure without throwing and reports false, without logging its arguments', async () => {
      const log = jest
        .spyOn((service as any).logger, 'error')
        .mockImplementation(() => undefined);
      const err = Object.assign(
        new Error('args: victim@example.com $argon2id'),
        {
          name: 'PrismaClientKnownRequestError',
          code: 'P2002',
        },
      );
      prisma.transformationHistory.create.mockRejectedValue(err);

      await expect(service.record(baseParams)).resolves.toBe(false);
      expect(String(log.mock.calls[0][0])).toContain('P2002');
      expect(String(log.mock.calls[0][0])).not.toContain('victim');
    });

    it('swallows a generic failure without throwing', async () => {
      prisma.transformationHistory.create.mockRejectedValue(
        new Error('db down'),
      );

      await expect(service.record(baseParams)).resolves.toBe(false);
    });

    it('computes expiresAt from the configured retention days', async () => {
      config.get.mockReturnValue(1);
      const now = Date.now();

      await service.record(baseParams);

      const { expiresAt } =
        prisma.transformationHistory.create.mock.calls[0][0].data;
      const diffMs = expiresAt.getTime() - now;
      expect(diffMs).toBeGreaterThan(23 * 60 * 60 * 1000);
      expect(diffMs).toBeLessThan(25 * 60 * 60 * 1000);
    });
  });

  describe('list', () => {
    const makeRow = (overrides: Record<string, unknown> = {}) => ({
      id: 'row-1',
      userId: 'user-1',
      type: TransformationType.FILE,
      sourceFormat: 'csv',
      targetFormat: 'json',
      status: TransformationStatus.SUCCESS,
      fileSize: 10,
      durationMs: 5,
      errorCode: null,
      fileId: null,
      saveState: 'NONE',
      fileContentType: null,
      expiresAt: new Date(Date.now() + 86400000),
      createdAt: new Date(),
      ...overrides,
    });

    it('builds a where clause using only the provided filters', async () => {
      prisma.transformationHistory.findMany.mockResolvedValue([]);

      await service.list({ userId: 'user-1', limit: 20 });

      expect(prisma.transformationHistory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'user-1' },
        }),
      );
    });

    it('includes type, sourceFormat, targetFormat, status and date range filters when given', async () => {
      prisma.transformationHistory.findMany.mockResolvedValue([]);

      const createdAtFrom = new Date('2026-01-01');
      const createdAtTo = new Date('2026-02-01');

      await service.list({
        userId: 'user-1',
        limit: 20,
        type: TransformationType.IMAGE,
        sourceFormat: 'png',
        targetFormat: 'jpeg',
        status: TransformationStatus.ERROR,
        createdAtFrom,
        createdAtTo,
      });

      expect(prisma.transformationHistory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            userId: 'user-1',
            type: TransformationType.IMAGE,
            sourceFormat: 'png',
            targetFormat: 'jpeg',
            status: TransformationStatus.ERROR,
            createdAt: { gte: createdAtFrom, lte: createdAtTo },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        }),
      );
    });

    it('applies the cursor when provided', async () => {
      prisma.transformationHistory.findMany.mockResolvedValue([]);

      const at = new Date('2026-01-02T03:04:05.000Z');
      const cursor = cursors.encode({ c: at.toISOString(), i: 'row-9' });

      await service.list({ userId: 'user-1', limit: 20, cursor });

      expect(prisma.transformationHistory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            AND: [
              {
                OR: [
                  { createdAt: { lt: at } },
                  { createdAt: at, id: { lt: 'row-9' } },
                ],
              },
            ],
          }),
        }),
      );
    });

    it('rejects a forged or malformed cursor', async () => {
      await expect(
        service.list({ userId: 'user-1', limit: 20, cursor: 'forged' }),
      ).rejects.toThrow(BadRequestException);

      const noPosition = cursors.encode({ c: 'not-a-date', i: 'x' });
      await expect(
        service.list({ userId: 'user-1', limit: 20, cursor: noPosition }),
      ).rejects.toThrow(BadRequestException);
    });

    it('returns nextCursor null and all items when there are fewer rows than the limit', async () => {
      const rows = [makeRow({ id: 'a' }), makeRow({ id: 'b' })];
      prisma.transformationHistory.findMany.mockResolvedValue(rows);

      const result = await service.list({ userId: 'user-1', limit: 2 });

      expect(result.items).toHaveLength(2);
      expect(result.nextCursor).toBeNull();
    });

    it('returns nextCursor and trims the extra row when more rows than the limit come back', async () => {
      const rows = [
        makeRow({ id: 'a' }),
        makeRow({ id: 'b' }),
        makeRow({ id: 'c' }),
      ];
      prisma.transformationHistory.findMany.mockResolvedValue(rows);

      const result = await service.list({ userId: 'user-1', limit: 2 });

      expect(result.items).toHaveLength(2);
      expect(result.items.map((item) => item.id)).toEqual(['a', 'b']);
      expect(cursors.decode(result.nextCursor!)).toEqual({
        c: rows[1].createdAt.toISOString(),
        i: 'b',
      });
    });

    it('marks hasSavedFile true only when fileId is present and not expired', async () => {
      const rows = [
        makeRow({ id: 'valid', fileId: 'key-1', saveState: 'SAVED' }),
        makeRow({
          id: 'expired',
          fileId: 'key-2',
          saveState: 'SAVED',
          expiresAt: new Date(Date.now() - 1000),
        }),
        makeRow({ id: 'none', fileId: null }),
      ];
      prisma.transformationHistory.findMany.mockResolvedValue(rows);

      const result = await service.list({ userId: 'user-1', limit: 10 });

      const byId = Object.fromEntries(
        result.items.map((item) => [item.id, item.hasSavedFile]),
      );
      expect(byId.valid).toBe(true);
      expect(byId.expired).toBe(false);
      expect(byId.none).toBe(false);
    });
  });

  describe('findById', () => {
    it('delegates to prisma findUnique by id', async () => {
      prisma.transformationHistory.findUnique.mockResolvedValue({ id: 'x' });

      const result = await service.findById('x');

      expect(prisma.transformationHistory.findUnique).toHaveBeenCalledWith({
        where: { id: 'x' },
      });
      expect(result).toEqual({ id: 'x' });
    });
  });

  describe('getFileStream', () => {
    const baseRecord = {
      id: 'row-1',
      saveState: 'SAVED',
      userId: 'user-1',
      type: TransformationType.FILE,
      sourceFormat: 'csv',
      targetFormat: 'json',
      status: TransformationStatus.SUCCESS,
      fileSize: 10,
      durationMs: 5,
      errorCode: null,
      fileContentType: 'application/json',
      createdAt: new Date(),
    };

    it('throws NotFoundException when fileId is missing', async () => {
      await expect(
        service.getFileStream({
          ...baseRecord,
          fileId: null,
          expiresAt: new Date(Date.now() + 86400000),
        } as never),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws NotFoundException while the save is still pending', async () => {
      await expect(
        service.getFileStream({
          ...baseRecord,
          fileId: 'key-1',
          saveState: 'PENDING',
          expiresAt: new Date(Date.now() + 86400000),
        } as never),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws NotFoundException when the record has expired', async () => {
      await expect(
        service.getFileStream({
          ...baseRecord,
          fileId: 'key-1',
          expiresAt: new Date(Date.now() - 1000),
        } as never),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('returns the stream and content type from storage when valid', async () => {
      const fakeStream = { pipe: jest.fn() };
      storage.download.mockResolvedValue(fakeStream);

      const result = await service.getFileStream({
        ...baseRecord,
        fileId: 'key-1',
        expiresAt: new Date(Date.now() + 86400000),
      } as never);

      expect(storage.download).toHaveBeenCalledWith('key-1');
      expect(result.stream).toBe(fakeStream);
      expect(result.contentType).toBe('application/json');
    });

    it('maps a missing storage object (NoSuchKey) to 404', async () => {
      storage.download.mockRejectedValue(
        Object.assign(new Error('gone'), { name: 'NoSuchKey' }),
      );

      await expect(
        service.getFileStream({
          ...baseRecord,
          fileId: 'key-1',
          expiresAt: new Date(Date.now() + 86400000),
        } as never),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('rethrows other storage errors', async () => {
      storage.download.mockRejectedValue(new Error('network'));

      await expect(
        service.getFileStream({
          ...baseRecord,
          fileId: 'key-1',
          expiresAt: new Date(Date.now() + 86400000),
        } as never),
      ).rejects.toThrow('network');
    });

    it('falls back to application/octet-stream when fileContentType is missing', async () => {
      storage.download.mockResolvedValue({ pipe: jest.fn() });

      const result = await service.getFileStream({
        ...baseRecord,
        fileId: 'key-1',
        fileContentType: null,
        expiresAt: new Date(Date.now() + 86400000),
      } as never);

      expect(result.contentType).toBe('application/octet-stream');
    });
  });
});
