import { randomUUID } from 'node:crypto';

import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';

import { loggableDetail } from '@/core/app/all-exceptions.filter';
import { PrismaService } from '@/core/database/prisma.service';
import { ConfigService } from '@/core/config/config.service';
import { SignedCursorService } from '@/core/pagination/signed-cursor.service';
import { StorageService } from '@/core/storage/storage.service';
import {
  Prisma,
  SaveState,
  TransformationHistory,
  TransformationStatus,
  TransformationType,
} from '@/generated/prisma/client';

export interface RecordTransformationParams {
  userId: string;
  type: TransformationType;
  sourceFormat: string;
  targetFormat: string;
  status: TransformationStatus;
  fileSize: number;
  durationMs: number;
  errorCode?: string;
  save?: {
    buffer: Buffer;
    contentType: string;
    extension: string;
  };
}

export interface ListHistoryParams {
  userId: string;
  cursor?: string;
  limit: number;
  type?: TransformationType;
  sourceFormat?: string;
  targetFormat?: string;
  status?: TransformationStatus;
  createdAtFrom?: Date;
  createdAtTo?: Date;
}

export interface HistoryItem {
  id: string;
  type: TransformationType;
  sourceFormat: string;
  targetFormat: string;
  status: TransformationStatus;
  fileSize: number;
  durationMs: number;
  errorCode: string | null;
  hasSavedFile: boolean;
  saveState: SaveState;
  createdAt: Date;
}

export interface ListHistoryResult {
  items: HistoryItem[];
  nextCursor: string | null;
}

@Injectable()
export class TransformationHistoryService {
  private readonly logger = new Logger(TransformationHistoryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly config: ConfigService,
    private readonly cursors: SignedCursorService,
  ) {}

  /**
   * Best-effort: a failure never fails the conversion. Returns false when the
   * row (and, for save=true, the queued result) could not be written, so the
   * caller can tell the client the save was not accepted.
   */
  async record(params: RecordTransformationParams): Promise<boolean> {
    try {
      const retentionDays = this.config.get('HISTORY_RETENTION_DAYS');
      const expiresAt = new Date(
        Date.now() + retentionDays * 24 * 60 * 60 * 1000,
      );

      // save=true: the bytes go into the outbox in the same statement as the
      // history row, so a crash can never lose an accepted save request.
      let save: Prisma.TransformationHistoryUncheckedCreateInput['saveJob'];
      let fileId: string | undefined;
      let fileContentType: string | undefined;
      let saveState: SaveState = SaveState.NONE;

      if (params.save) {
        if (
          params.save.buffer.length > this.config.get('HISTORY_MAX_SAVED_BYTES')
        ) {
          this.logger.warn(
            `Result of ${params.save.buffer.length} bytes exceeds the saved-result cap; not saving`,
          );
          saveState = SaveState.FAILED;
        } else {
          fileId = `transformations/${params.userId}/${randomUUID()}.${params.save.extension}`;
          fileContentType = params.save.contentType;
          saveState = SaveState.PENDING;
          save = {
            create: {
              storageKey: fileId,
              contentType: params.save.contentType,
              payload: new Uint8Array(params.save.buffer),
            },
          };
        }
      }

      await this.prisma.$transaction(async (tx) => {
        // A request that passed the auth guard just before the account started
        // being erased must not add rows after the eraser has swept them. The
        // share lock orders this insert against the status change: either the
        // deletion starts first and we see it here, or it waits for this
        // commit and the eraser (which runs after it) finds the row.
        const owner = await tx.$queryRaw<{ status: string }[]>`
          SELECT "status"::text AS "status" FROM "User"
          WHERE "id" = ${params.userId} FOR SHARE`;
        if (
          owner.length === 0 ||
          owner[0].status === 'DELETING' ||
          owner[0].status === 'DELETED'
        ) {
          return;
        }

        await tx.transformationHistory.create({
          data: {
            userId: params.userId,
            type: params.type,
            sourceFormat: params.sourceFormat,
            targetFormat: params.targetFormat,
            status: params.status,
            fileSize: params.fileSize,
            durationMs: params.durationMs,
            errorCode: params.errorCode,
            fileId,
            fileContentType,
            saveState,
            saveJob: save,
            expiresAt,
          },
        });
      });
      return true;
    } catch (error) {
      this.logger.error(
        `Failed to record transformation history: ${loggableDetail(error)}`,
      );
      return false;
    }
  }

  async list(params: ListHistoryParams): Promise<ListHistoryResult> {
    const {
      userId,
      cursor,
      limit,
      type,
      sourceFormat,
      targetFormat,
      status,
      createdAtFrom,
      createdAtTo,
    } = params;

    const where: Prisma.TransformationHistoryWhereInput = {
      userId,
      ...(type ? { type } : {}),
      ...(sourceFormat ? { sourceFormat } : {}),
      ...(targetFormat ? { targetFormat } : {}),
      ...(status ? { status } : {}),
      ...(createdAtFrom || createdAtTo
        ? {
            createdAt: {
              ...(createdAtFrom ? { gte: createdAtFrom } : {}),
              ...(createdAtTo ? { lte: createdAtTo } : {}),
            },
          }
        : {}),
    };

    // Keyset on (createdAt desc, id desc): stable even when rows share a timestamp.
    if (cursor) {
      const position = this.cursors.decode<{ c: string; i: string }>(cursor);
      const createdAt = new Date(position.c);
      if (!position.i || Number.isNaN(createdAt.getTime())) {
        throw new BadRequestException('Invalid cursor');
      }
      where.AND = [
        {
          OR: [
            { createdAt: { lt: createdAt } },
            { createdAt, id: { lt: position.i } },
          ],
        },
      ];
    }

    const rows = await this.prisma.transformationHistory.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const last = items[items.length - 1];

    return {
      items: items.map((row) => this.toHistoryItem(row)),
      nextCursor:
        hasMore && last
          ? this.cursors.encode({ c: last.createdAt.toISOString(), i: last.id })
          : null,
    };
  }

  findById(itemId: string) {
    return this.prisma.transformationHistory.findUnique({
      where: { id: itemId },
    });
  }

  async getFileStream(
    record: TransformationHistory,
  ): Promise<{ stream: NodeJS.ReadableStream; contentType: string }> {
    if (
      !record.fileId ||
      record.saveState !== SaveState.SAVED ||
      record.expiresAt < new Date()
    ) {
      throw new NotFoundException();
    }

    let stream: NodeJS.ReadableStream;
    try {
      stream = await this.storage.download(record.fileId);
    } catch (error) {
      if (isMissingObjectError(error)) {
        this.logger.warn(
          `Stored file ${record.fileId} for history ${record.id} is missing from storage`,
        );
        throw new NotFoundException();
      }
      throw error;
    }
    return {
      stream,
      contentType: record.fileContentType ?? 'application/octet-stream',
    };
  }

  private toHistoryItem(row: TransformationHistory): HistoryItem {
    return {
      id: row.id,
      type: row.type,
      sourceFormat: row.sourceFormat,
      targetFormat: row.targetFormat,
      status: row.status,
      fileSize: row.fileSize,
      durationMs: row.durationMs,
      errorCode: row.errorCode,
      hasSavedFile:
        row.saveState === SaveState.SAVED && row.expiresAt >= new Date(),
      saveState: row.saveState,
      createdAt: row.createdAt,
    };
  }
}

function isMissingObjectError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    ('name' in error || 'Code' in error) &&
    ((error as { name?: string }).name === 'NoSuchKey' ||
      (error as { Code?: string }).Code === 'NoSuchKey')
  );
}
