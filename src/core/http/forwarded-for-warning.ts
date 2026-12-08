import { Logger } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { hasForwardedFor, parseTrustProxy } from './trust-proxy';

const WARN_INTERVAL_MS = 10 * 60 * 1000;

/**
 * With no trusted proxy configured, X-Forwarded-For is ignored. If requests
 * carry it anyway the app is probably behind a load balancer and every client
 * shares the balancer's throttle bucket, so say so (rate limited).
 */
export function warnOnUntrustedForwardedFor(
  app: NestFastifyApplication,
  trustProxyRaw: string | undefined,
  logger = new Logger('TrustProxy'),
): void {
  if (parseTrustProxy(trustProxyRaw) !== false) return;

  let lastWarnedAt = 0;
  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onRequest', (request, _reply, done) => {
      const now = Date.now();
      if (
        hasForwardedFor(request.headers) &&
        now - lastWarnedAt > WARN_INTERVAL_MS
      ) {
        lastWarnedAt = now;
        logger.warn(
          'Received X-Forwarded-For but TRUST_PROXY is not set: it is ignored, so all clients behind the proxy share one throttle bucket. Set TRUST_PROXY to the exact number of proxies in front of the app.',
        );
      }
      done();
    });
}
