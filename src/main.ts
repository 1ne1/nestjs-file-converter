import 'dotenv/config';
import './core/telemetry/tracing';

import { ConfigService } from '@/core/config/config.service';

import compression from '@fastify/compress';
import fastifyCookie from '@fastify/cookie';
import multipart from '@fastify/multipart';

import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';

import { setupApiDocs } from '@/core/docs/setup-docs';
import { generateRequestId } from '@/core/http/request-id';
import { parseTrustProxy } from '@/core/http/trust-proxy';

import { AppModule } from './core/app/app.module';

async function bootstrap() {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({
      trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
      genReqId: generateRequestId,
    }),
    { bufferLogs: true },
  );

  app.useLogger(app.get(Logger));

  await app.register(compression);

  const configService = app.get(ConfigService);

  app.enableCors({
    origin: configService.get('CORS_ALLOWED_ORIGINS'),
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE',
    credentials: true,
    preflightContinue: false,
    optionsSuccessStatus: 204,
  });

  const cookieSecret = configService.get('COOKIE_SECRET');

  await app.register(fastifyCookie, {
    secret: cookieSecret,
  });

  await app.register(multipart, {
    limits: { fileSize: configService.get('UPLOAD_MAX_BYTES') },
  });

  if (configService.get('NODE_ENV') !== 'production') {
    setupApiDocs(app);
  }

  const port = configService.get('PORT');

  await app.listen(port);
}

void bootstrap();
