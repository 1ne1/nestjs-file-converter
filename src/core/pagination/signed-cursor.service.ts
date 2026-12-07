import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { BadRequestException, Injectable } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';

/**
 * Opaque, tamper-evident pagination cursors: base64url(json) + "." + HMAC.
 * Clients cannot forge or edit a cursor, so keyset values stay trustworthy.
 */
@Injectable()
export class SignedCursorService {
  private readonly key: Buffer;

  constructor(config: ConfigService) {
    this.key = createHash('sha256')
      .update(`cursor:${config.get('COOKIE_SECRET')}`)
      .digest();
  }

  encode(payload: Record<string, string | number | null>): string {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${body}.${this.sign(body)}`;
  }

  decode<T extends Record<string, unknown>>(cursor: string): T {
    const [body, signature, ...rest] = cursor.split('.');

    if (!body || !signature || rest.length > 0) {
      throw new BadRequestException('Invalid cursor');
    }

    const expected = Buffer.from(this.sign(body));
    const actual = Buffer.from(signature);
    if (
      expected.length !== actual.length ||
      !timingSafeEqual(expected, actual)
    ) {
      throw new BadRequestException('Invalid cursor');
    }

    try {
      return JSON.parse(Buffer.from(body, 'base64url').toString()) as T;
    } catch {
      throw new BadRequestException('Invalid cursor');
    }
  }

  private sign(body: string): string {
    return createHmac('sha256', this.key).update(body).digest('base64url');
  }
}
