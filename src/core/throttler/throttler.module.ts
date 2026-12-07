import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import {
  ThrottlerGuard,
  ThrottlerModule as NestThrottlerModule,
} from '@nestjs/throttler';
import Redis from 'ioredis';

import { ConfigModule } from '@/core/config/config.module';
import { ConfigService } from '@/core/config/config.service';

import { configureThrottleSettings } from './throttle-settings';

@Module({
  imports: [
    NestThrottlerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        configureThrottleSettings({
          sensitiveLimit: config.get('SENSITIVE_THROTTLE_LIMIT'),
          sensitiveTtlMs: config.get('SENSITIVE_THROTTLE_TTL_MS'),
        });

        // Counters must be shared across instances, so use Redis when it is
        // configured; without it each instance throttles on its own (dev).
        const redisUrl = config.get('REDIS_URL');

        return {
          throttlers: [
            {
              ttl: config.get('THROTTLE_GLOBAL_TTL'),
              limit: config.get('THROTTLE_GLOBAL_LIMIT'),
            },
          ],
          storage: redisUrl
            ? new ThrottlerStorageRedisService(new Redis(redisUrl))
            : undefined,
        };
      },
    }),
  ],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
  exports: [NestThrottlerModule],
})
export class ThrottlerModule {}
