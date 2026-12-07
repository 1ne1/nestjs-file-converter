import { PayloadTooLargeException } from '@nestjs/common';
import { Readable } from 'node:stream';

import { readUploadWithLimit } from './multipart-field';

describe('readUploadWithLimit', () => {
  it('returns the whole body when within the limit', async () => {
    const file = {
      file: Readable.from([Buffer.from('ab'), Buffer.from('cd')]),
    };
    await expect(readUploadWithLimit(file, 4, 'csv')).resolves.toEqual(
      Buffer.from('abcd'),
    );
  });

  it('aborts with 413 once the limit is exceeded and stops reading', async () => {
    const stream = Readable.from([
      Buffer.alloc(3),
      Buffer.alloc(3),
      Buffer.alloc(3),
    ]);
    await expect(
      readUploadWithLimit({ file: stream }, 5, 'png'),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);
    expect(stream.destroyed).toBe(true);
  });

  it('maps the multipart plugin size error to 413', async () => {
    const file = {
      file: (async function* (): AsyncGenerator<Buffer> {
        await Promise.resolve();
        yield Buffer.alloc(1);
        throw Object.assign(new Error('too large'), {
          code: 'FST_REQ_FILE_TOO_LARGE',
        });
      })(),
    };
    await expect(readUploadWithLimit(file, 10, 'json')).rejects.toBeInstanceOf(
      PayloadTooLargeException,
    );
  });
});
