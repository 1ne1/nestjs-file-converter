import { BadRequestException } from '@nestjs/common';

import { SignedCursorService } from './signed-cursor.service';

describe('SignedCursorService', () => {
  const make = (secret = 'a'.repeat(32)) =>
    new SignedCursorService({ get: () => secret } as never);

  it('round-trips a payload', () => {
    const service = make();
    const cursor = service.encode({ c: '2026-01-01T00:00:00.000Z', i: 'x' });
    expect(service.decode(cursor)).toEqual({
      c: '2026-01-01T00:00:00.000Z',
      i: 'x',
    });
  });

  it('rejects a tampered body', () => {
    const service = make();
    const [, signature] = service.encode({ i: 'a' }).split('.');
    const forged = `${Buffer.from(JSON.stringify({ i: 'b' })).toString('base64url')}.${signature}`;
    expect(() => service.decode(forged)).toThrow(BadRequestException);
  });

  it('rejects a cursor signed with another secret', () => {
    const cursor = make('b'.repeat(32)).encode({ i: 'a' });
    expect(() => make().decode(cursor)).toThrow(BadRequestException);
  });

  it.each(['', 'abc', 'a.b.c', '.sig', 'body.'])(
    'rejects malformed %p',
    (c) => {
      expect(() => make().decode(c)).toThrow(BadRequestException);
    },
  );

  it('rejects a correctly signed non-JSON body', () => {
    const service = make();
    const body = Buffer.from('not json').toString('base64url');
    const signed = service.encode({}).split('.')[1];
    expect(() => service.decode(`${body}.${signed}`)).toThrow(
      BadRequestException,
    );
  });
});
