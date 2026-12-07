import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { ConfigService } from '@/core/config/config.service';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Cross-site request forgery defence for cookie-authenticated requests.
 * Browsers attach `Origin` (or at least `Referer`) to every cross-site
 * state-changing request and page scripts cannot forge either, so any unsafe
 * request that carries credentials must come from an allowed origin. Safe
 * methods never change state (confirmation links are an interstitial page
 * that POSTs), so they are not checked. Requests with no cookies at all are
 * not CSRF-able, which keeps curl/CLI and pre-login calls working.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  private readonly allowed: Set<string>;

  constructor(config: ConfigService) {
    this.allowed = new Set(
      [...config.get('CORS_ALLOWED_ORIGINS'), config.get('APP_BASE_URL')]
        .map(toOrigin)
        .filter((origin): origin is string => origin !== null),
    );
  }

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    if (SAFE_METHODS.has(request.method)) return true;

    const cookies = request.cookies ?? {};
    const hasCredentials = Boolean(
      cookies['access_token'] || cookies['refresh_token'],
    );

    const origin = headerValue(request.headers.origin);
    const referer = headerValue(request.headers.referer);
    const source = origin ?? (referer ? toOrigin(referer) : undefined);

    if (source === undefined || source === null) {
      if (hasCredentials) {
        throw new ForbiddenException('Cross-site request rejected');
      }
      return true;
    }
    // A "null" origin (sandboxed iframe, redirect chains) is never trusted.
    if (!this.allowed.has(source)) {
      throw new ForbiddenException('Cross-site request rejected');
    }
    return true;
  }
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function toOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.origin === 'null' ? null : url.origin;
  } catch {
    return null;
  }
}
