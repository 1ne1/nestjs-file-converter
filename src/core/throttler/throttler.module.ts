import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import {
  ThrottlerGuard,
  ThrottlerModule as NestThrottlerModule,
} from '@nestjs/throttler';

import { ConfigModule } from '@/core/config/config.module';
import { ConfigService } from '@/core/config/config.service';

import { FailOpenThrottlerStorage } from './fail-open-throttler-storage';
import { configureThrottleSettings } from './throttle-settings';

/** Owns the Redis client so it is closed on shutdown. */
@Module({
  imports: [ConfigModule],
  providers: [FailOpenThrottlerStorage],
  exports: [FailOpenThrottlerStorage],
})
class ThrottlerStorageModule {}

@Module({
  imports: [
    NestThrottlerModule.forRootAsync({
      imports: [ConfigModule, ThrottlerStorageModule],
      inject: [ConfigService, FailOpenThrottlerStorage],
      useFactory: (
        config: ConfigService,
        storage: FailOpenThrottlerStorage,
      ) => {
        configureThrottleSettings({
          sensitiveLimit: config.get('SENSITIVE_THROTTLE_LIMIT'),
          sensitiveTtlMs: config.get('SENSITIVE_THROTTLE_TTL_MS'),
        });

        return {
          throttlers: [
            {
              ttl: config.get('THROTTLE_GLOBAL_TTL'),
              limit: config.get('THROTTLE_GLOBAL_LIMIT'),
            },
          ],
          // Redis when REDIS_URL is set (shared counters), else per-instance.
          storage,
        };
      },
    }),
  ],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
  exports: [NestThrottlerModule],
})
export class ThrottlerModule {}
