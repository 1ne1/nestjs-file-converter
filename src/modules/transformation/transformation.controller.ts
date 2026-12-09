import {
  BadRequestException,
  ForbiddenException,
  Controller,
  Get,
  PayloadTooLargeException,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import { recordConversion } from '@/core/telemetry/metrics';
import { JwtAuthGuard } from '@/core/auth/jwt-auth.guard';
import type { AuthenticatedRequest } from '@/core/auth/jwt-auth.guard';
import { ConfigService } from '@/core/config/config.service';
import {
  readMultipartUpload,
  parseOptionalMultipartField,
  parseRequiredMultipartField,
} from '@/core/http/multipart-field';
import { TransformationType } from '@/generated/prisma/client';
import { saveFlagSchema } from '@/modules/transformation-history/dto/save-flag.dto';
import { PERMISSIONS } from '@/modules/rbac/permission-catalog';
import { PermissionGuard } from '@/modules/rbac/permission.guard';
import { RbacService } from '@/modules/rbac/rbac.service';
import { RequirePermission } from '@/modules/rbac/require-permission.decorator';
import { TransformationHistoryService } from '@/modules/transformation-history/transformation-history.service';

import { targetFormatSchema } from './dto/convert.dto';
import { FormatRegistryService } from './formats/format-registry.service';
import {
  CONTENT_TYPES,
  detectFormatFromFilename,
  EXTENSIONS,
  FileFormat,
} from './formats/format.types';
import { WorkerConversionService } from './formats/worker-conversion.service';

type SizeLimitConfigKey =
  | 'CONVERT_MAX_SIZE_CSV_BYTES'
  | 'CONVERT_MAX_SIZE_JSON_BYTES'
  | 'CONVERT_MAX_SIZE_XML_BYTES'
  | 'CONVERT_MAX_SIZE_YAML_BYTES';

const SIZE_LIMIT_CONFIG_KEYS: Record<FileFormat, SizeLimitConfigKey> = {
  csv: 'CONVERT_MAX_SIZE_CSV_BYTES',
  json: 'CONVERT_MAX_SIZE_JSON_BYTES',
  xml: 'CONVERT_MAX_SIZE_XML_BYTES',
  yaml: 'CONVERT_MAX_SIZE_YAML_BYTES',
};

@Controller('api/convert')
export class TransformationController {
  constructor(
    private readonly registry: FormatRegistryService,
    private readonly conversion: WorkerConversionService,
    private readonly config: ConfigService,
    private readonly history: TransformationHistoryService,
    private readonly rbac: RbacService,
  ) {}

  @Get('formats')
  @UseGuards(JwtAuthGuard)
  listFormats() {
    return this.registry.listFormats();
  }

  @Post()
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission(PERMISSIONS.TRANSFORMATIONS_CONVERT)
  async convert(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    // The whole body is read before any field is looked at (a field may
    // arrive after the file, in a later chunk); the file itself is streamed
    // and cut off as soon as the per-format limit is hit.
    let sourceFormat!: FileFormat;
    const upload = await readMultipartUpload(req, (filename) => {
      sourceFormat = detectFormatFromFilename(filename);
      return {
        maxBytes: this.config.get(SIZE_LIMIT_CONFIG_KEYS[sourceFormat]),
        describe: sourceFormat,
      };
    });
    if (!upload) {
      throw new BadRequestException('file is required');
    }
    const { buffer, fields } = upload;

    const targetFormat = parseRequiredMultipartField(
      fields.targetFormat,
      targetFormatSchema,
      'targetFormat must be one of: csv, json, xml, yaml',
    );

    const save =
      parseOptionalMultipartField(
        fields.save,
        saveFlagSchema,
        'save must be a boolean',
      ) ?? false;

    if (
      save &&
      !(await this.rbac.hasPermission(
        req.user.id,
        PERMISSIONS.TRANSFORMATIONS_SAVE,
      ))
    ) {
      throw new ForbiddenException('Saving results is not permitted');
    }

    if (sourceFormat === targetFormat) {
      throw new BadRequestException(
        'Source and target formats must be different',
      );
    }

    const maxSize = this.config.get(SIZE_LIMIT_CONFIG_KEYS[sourceFormat]);
    if (buffer.length > maxSize) {
      throw new PayloadTooLargeException(
        `File exceeds the ${sourceFormat} size limit of ${maxSize} bytes`,
      );
    }

    const startedAt = Date.now();
    let output: Buffer;
    try {
      output = await this.conversion.convert(
        sourceFormat,
        targetFormat,
        buffer,
      );
    } catch (error) {
      recordConversion({
        type: 'file',
        source: sourceFormat,
        target: targetFormat,
        status: 'error',
        durationMs: Date.now() - startedAt,
      });
      await this.history.record({
        userId: req.user.id,
        type: TransformationType.FILE,
        sourceFormat,
        targetFormat,
        status: 'ERROR',
        fileSize: buffer.length,
        durationMs: Date.now() - startedAt,
        errorCode: errorCodeOf(error),
      });
      throw error;
    }

    recordConversion({
      type: 'file',
      source: sourceFormat,
      target: targetFormat,
      status: 'success',
      durationMs: Date.now() - startedAt,
    });
    const recorded = await this.history.record({
      userId: req.user.id,
      type: TransformationType.FILE,
      sourceFormat,
      targetFormat,
      status: 'SUCCESS',
      fileSize: buffer.length,
      durationMs: Date.now() - startedAt,
      save: save
        ? {
            buffer: output,
            contentType: CONTENT_TYPES[targetFormat],
            extension: EXTENSIONS[targetFormat],
          }
        : undefined,
    });

    if (save && !recorded) {
      // The conversion succeeded but its saved copy could not be queued.
      res.header('X-Save-Accepted', 'false');
    }

    res.header('Content-Type', CONTENT_TYPES[targetFormat]);
    res.header(
      'Content-Disposition',
      `attachment; filename="converted.${EXTENSIONS[targetFormat]}"`,
    );

    return output;
  }
}

function errorCodeOf(error: unknown): string {
  if (error && typeof error === 'object' && 'errorCode' in error) {
    return String((error as { errorCode: unknown }).errorCode);
  }
  return error instanceof Error ? error.constructor.name : 'UnknownError';
}
