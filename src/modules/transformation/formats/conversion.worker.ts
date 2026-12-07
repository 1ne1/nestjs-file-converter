import { HttpException, HttpStatus } from '@nestjs/common';

import { FormatRegistryService } from './format-registry.service';
import type { FileFormat } from './format.types';

export interface ConversionRequest {
  sourceFormat: FileFormat;
  targetFormat: FileFormat;
  buffer: Buffer;
}

export type ConversionResponse =
  | { ok: true; output: Buffer }
  | { ok: false; status: number; name: string; message: string };

const registry = new FormatRegistryService();

/** Piscina task handler: runs inside a pooled worker thread. */
export default function convert(
  request: ConversionRequest,
): ConversionResponse {
  try {
    const output = registry.convert(
      request.sourceFormat,
      request.targetFormat,
      Buffer.from(request.buffer),
    );
    return { ok: true, output };
  } catch (error) {
    return {
      ok: false,
      status:
        error instanceof HttpException
          ? error.getStatus()
          : HttpStatus.INTERNAL_SERVER_ERROR,
      name: error instanceof Error ? error.constructor.name : 'Error',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
