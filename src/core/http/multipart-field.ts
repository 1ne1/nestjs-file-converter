import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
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

export interface MultipartUpload {
  filename: string;
  buffer: Buffer;
  /** Every non-file part, wherever it sat relative to the file. */
  fields: Record<string, Multipart | undefined>;
}

/**
 * Reads a multipart request with one file and any number of form fields to the
 * end. `req.file()` resolves as soon as the file part starts, and fields that
 * follow the file are only parsed once more bytes arrive, so reading
 * `file.fields` right after draining the file raced the network: a
 * `targetFormat` sent in a later TCP chunk was missing (a spurious 400).
 * Iterating the parts to the end waits for the whole body.
 *
 * `limitFor` runs when the file part is reached (filename known, nothing read
 * yet) and may throw, e.g. 415 for an unsupported extension.
 */
export async function readMultipartUpload(
  req: Pick<FastifyRequest, 'parts'>,
  limitFor: (filename: string) => { maxBytes: number; describe: string },
): Promise<MultipartUpload | undefined> {
  const fields: Record<string, Multipart | undefined> = {};
  let upload: { filename: string; buffer: Buffer } | undefined;

  for await (const part of req.parts()) {
    if (part.type === 'field') {
      const existing = fields[part.fieldname];
      // The first value of a repeated field wins, as with file.fields[x][0].
      fields[part.fieldname] = existing ?? part;
      continue;
    }
    if (upload) {
      part.file.destroy();
      throw new BadRequestException('Only one file may be uploaded');
    }
    const { maxBytes, describe } = limitFor(part.filename);
    upload = {
      filename: part.filename,
      buffer: await readUploadWithLimit(part, maxBytes, describe),
    };
  }

  return upload && { ...upload, fields };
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
