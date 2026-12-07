import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import type { Multipart } from '@fastify/multipart';
import type { ZodType } from 'zod';

export function getMultipartFieldValue(
  field: Multipart | Multipart[] | undefined,
): unknown {
  const entry = Array.isArray(field) ? field[0] : field;
  if (!entry || entry.type !== 'field') {
    return undefined;
  }
  return entry.value;
}

export function parseRequiredMultipartField<T>(
  field: Multipart | Multipart[] | undefined,
  schema: ZodType<T>,
  message: string,
): T {
  const result = schema.safeParse(getMultipartFieldValue(field));
  if (!result.success) {
    throw new BadRequestException(message);
  }
  return result.data;
}

export function parseOptionalMultipartField<T>(
  field: Multipart | Multipart[] | undefined,
  schema: ZodType<T>,
  message: string,
): T | undefined {
  const value = getMultipartFieldValue(field);
  if (value === undefined || value === '') {
    return undefined;
  }
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new BadRequestException(message);
  }
  return result.data;
}

export function isFileTooLargeError(error: unknown): error is { code: string } {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code: unknown }).code === 'FST_REQ_FILE_TOO_LARGE'
  );
}

/**
 * Reads an uploaded file stream into memory but aborts as soon as it exceeds
 * `maxBytes`, so an oversized body is never fully buffered. The limit is the
 * per-format one, applied after the filename (and thus format) is known.
 */
export async function readUploadWithLimit(
  file: { file: AsyncIterable<Buffer | string> & { destroy?: () => void } },
  maxBytes: number,
  describe: string,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of file.file) {
      const part = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += part.length;
      if (total > maxBytes) {
        file.file.destroy?.();
        throw new PayloadTooLargeException(
          `File exceeds the ${describe} size limit of ${maxBytes} bytes`,
        );
      }
      chunks.push(part);
    }
  } catch (error) {
    if (isFileTooLargeError(error)) {
      throw new PayloadTooLargeException('Uploaded file is too large');
    }
    throw error;
  }
  return Buffer.concat(chunks);
}
