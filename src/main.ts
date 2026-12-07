import 'dotenv/config';
import './core/telemetry/tracing';

import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Logger } from 'nestjs-pino';

import { ConfigService } from '@/core/config/config.service';
import { generateRequestId } from '@/core/http/request-id';
import { parseTrustProxy } from '@/core/http/trust-proxy';

import { AppModule } from './core/app/app.module';
import { configureApp } from './core/app/configure-app';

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
  await configureApp(app);

  const config = app.get(ConfigService);
  await app.listen(config.get('PORT'), config.get('HOST'));
}

void bootstrap();
