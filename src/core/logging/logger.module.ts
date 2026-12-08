import { Module } from '@nestjs/common';
import { LoggerModule as PinoLoggerModule } from 'nestjs-pino';

import { ConfigModule } from '@/core/config/config.module';
import { ConfigService } from '@/core/config/config.service';

import { buildPinoHttpOptions } from './pino-options';

/**
 * Structured JSON logging. Every line carries the active trace/span id so it
 * can be joined with traces, and credentials never reach the log sink.
 */
@Module({
  imports: [
    PinoLoggerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        pinoHttp: buildPinoHttpOptions(config.get('LOG_LEVEL')),
      }),
    }),
  ],
  exports: [PinoLoggerModule],
})
export class LoggerModule {}
