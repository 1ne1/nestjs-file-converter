import compression from '@fastify/compress';
import fastifyCookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { ConfigService } from '@/core/config/config.service';
import { setupApiDocs } from '@/core/docs/setup-docs';
import { warnOnUntrustedForwardedFor } from '@/core/http/forwarded-for-warning';

/**
 * Everything bootstrap does to the Fastify app besides listening, shared with
 * the e2e suite so tests exercise the same cookie/CORS/multipart wiring.
 */
export async function configureApp(app: NestFastifyApplication): Promise<void> {
  const config = app.get(ConfigService);

  warnOnUntrustedForwardedFor(app, config.get('TRUST_PROXY'));

  await app.register(compression);

  app.enableCors({
    origin: config.get('CORS_ALLOWED_ORIGINS'),
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE',
    credentials: true,
    preflightContinue: false,
    optionsSuccessStatus: 204,
  });

  await app.register(fastifyCookie, { secret: config.get('COOKIE_SECRET') });

  await app.register(multipart, {
    limits: { fileSize: config.get('UPLOAD_MAX_BYTES') },
  });

  if (config.get('NODE_ENV') !== 'production') {
    setupApiDocs(app);
  }
}
