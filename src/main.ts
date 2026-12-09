import 'dotenv/config';
import './core/telemetry/tracing';

import { NestFactory } from '@nestjs/core';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger } from 'nestjs-pino';

import { ConfigService } from '@/core/config/config.service';
import { createFastifyAdapter } from '@/core/http/create-adapter';

import { AppModule } from './core/app/app.module';
import { configureApp } from './core/app/configure-app';

async function bootstrap() {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    createFastifyAdapter(),
    { bufferLogs: true },
  );

  app.useLogger(app.get(Logger));
  await configureApp(app);
  // Run OnApplicationShutdown (closes Redis, pools) on SIGTERM/SIGINT.
  app.enableShutdownHooks();

  const config = app.get(ConfigService);
  await app.listen(config.get('PORT'), config.get('HOST'));
}

void bootstrap();
