import { ForbiddenException, NotFoundException } from '@nestjs/common';

import type { AuthenticatedRequest } from '@/core/auth/jwt-auth.guard';
import {
  TransformationStatus,
  TransformationType,
} from '@/generated/prisma/client';
import { PERMISSION_KEY } from '@/modules/rbac/require-permission.decorator';

import {
  TransformationHistoryAdminController,
  TransformationHistoryController,
} from './transformation-history.controller';

const req = (userId: string): AuthenticatedRequest =>
  ({
    user: { id: userId, email: 'user@example.com' },
  }) as AuthenticatedRequest;

const res = () => ({ header: jest.fn() });

describe('TransformationHistoryController', () => {
  let history: {
    list: jest.Mock;
    findById: jest.Mock;
    getFileStream: jest.Mock;
  };
  let controller: TransformationHistoryController;

  beforeEach(() => {
    history = {
      list: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
      findById: jest.fn(),
      getFileStream: jest.fn(),
    };
    controller = new TransformationHistoryController(history as never);
  });

  describe('list', () => {
    it("lists only the caller's own history", async () => {
      await controller.list(req('user-1'), { limit: 20 } as never);

      expect(history.list).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1' }),
      );
    });

    it('uppercases type and status and converts date strings to Date instances', async () => {
      await controller.list(req('user-1'), {
        limit: 20,
        type: 'file',
        status: 'error',
        sourceFormat: 'csv',
        targetFormat: 'json',
        createdAtFrom: '2026-01-01T00:00:00.000Z',
        createdAtTo: '2026-02-01T00:00:00.000Z',
      } as never);

      expect(history.list).toHaveBeenCalledWith({
        userId: 'user-1',
        cursor: undefined,
        limit: 20,
        type: TransformationType.FILE,
        sourceFormat: 'csv',
        targetFormat: 'json',
        status: TransformationStatus.ERROR,
        createdAtFrom: new Date('2026-01-01T00:00:00.000Z'),
        createdAtTo: new Date('2026-02-01T00:00:00.000Z'),
      });
    });

    it('leaves optional filters undefined when not provided', async () => {
      await controller.list(req('user-1'), { limit: 20 } as never);

      expect(history.list).toHaveBeenCalledWith(
        expect.objectContaining({
          type: undefined,
          status: undefined,
          createdAtFrom: undefined,
        }),
      );
    });
  });

  describe('download', () => {
    it('404s when the record does not exist', async () => {
      history.findById.mockResolvedValue(null);

      await expect(
        controller.download('item-1', req('user-1'), res() as never),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it("forbids downloading another user's record on the self route", async () => {
      history.findById.mockResolvedValue({ id: 'item-1', userId: 'owner' });

      await expect(
        controller.download('item-1', req('user-1'), res() as never),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(history.getFileStream).not.toHaveBeenCalled();
    });

    it('streams the owner file with download headers', async () => {
      const record = { id: 'item-1', userId: 'user-1', targetFormat: 'json' };
      history.findById.mockResolvedValue(record);
      history.getFileStream.mockResolvedValue({
        stream: 'stream-1',
        contentType: 'application/json',
      });
      const reply = res();

      const result = await controller.download(
        'item-1',
        req('user-1'),
        reply as never,
      );

      expect(result).toBe('stream-1');
      expect(reply.header).toHaveBeenCalledWith(
        'Content-Type',
        'application/json',
      );
      expect(reply.header).toHaveBeenCalledWith(
        'Content-Disposition',
        'attachment; filename="transformation-item-1.json"',
      );
    });
  });
});

describe('TransformationHistoryAdminController', () => {
  let history: {
    list: jest.Mock;
    findById: jest.Mock;
    getFileStream: jest.Mock;
  };
  let users: { findById: jest.Mock };
  let controller: TransformationHistoryAdminController;

  beforeEach(() => {
    history = {
      list: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
      findById: jest.fn(),
      getFileStream: jest.fn(),
    };
    users = { findById: jest.fn().mockResolvedValue({ id: 'user-2' }) };
    controller = new TransformationHistoryAdminController(
      history as never,
      users as never,
    );
  });

  it('requires the *_any permissions', () => {
    const proto = TransformationHistoryAdminController.prototype;
    expect(
      Reflect.getMetadata(
        PERMISSION_KEY,
        Object.getOwnPropertyDescriptor(proto, 'list')?.value as object,
      ),
    ).toBe('transformations@history_any');
    expect(
      Reflect.getMetadata(
        PERMISSION_KEY,
        Object.getOwnPropertyDescriptor(proto, 'download')?.value as object,
      ),
    ).toBe('transformations@download_any');
  });

  it("lists the target user's history", async () => {
    await controller.list('user-2', { limit: 20 } as never);

    expect(history.list).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-2' }),
    );
  });

  it('404s for an unknown user instead of returning an empty page', async () => {
    users.findById.mockResolvedValue(null);

    await expect(
      controller.list('ghost', { limit: 20 } as never),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      controller.download('ghost', 'item', res() as never),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('404s when the record belongs to a different user', async () => {
    history.findById.mockResolvedValue({
      id: 'item-1',
      userId: 'someone-else',
    });

    await expect(
      controller.download('user-2', 'item-1', res() as never),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('streams the file of the target user', async () => {
    history.findById.mockResolvedValue({
      id: 'item-1',
      userId: 'user-2',
      targetFormat: 'png',
    });
    history.getFileStream.mockResolvedValue({
      stream: 'stream-2',
      contentType: 'image/png',
    });

    const result = await controller.download(
      'user-2',
      'item-1',
      res() as never,
    );

    expect(result).toBe('stream-2');
  });
});
