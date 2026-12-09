import {
  Inject,
  Injectable,
  Logger,
  OnApplicationShutdown,
  Optional,
} from '@nestjs/common';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import type { ThrottlerStorageRecord } from '@nestjs/throttler/dist/throttler-storage-record.interface';
import Redis from 'ioredis';

import { ConfigService } from '@/core/config/config.service';

/** Test seam: replaces the Redis-backed storage. */
export const THROTTLER_PRIMARY_STORAGE = Symbol('THROTTLER_PRIMARY_STORAGE');

/** Per-command budget: a slow Redis must not stall the request path. */
export const REDIS_COMMAND_TIMEOUT_MS = 200;
const LOG_INTERVAL_MS = 30_000;

/**
 * Throttle counters in Redis, shared across instances, that never take the
 * API down with them: a Redis error or timeout is logged (at most every 30s)
 * and the hit is counted in a per-instance in-memory store instead, so
 * limiting degrades to per-instance rather than failing every request.
 */
@Injectable()
export class FailOpenThrottlerStorage
  implements ThrottlerStorage, OnApplicationShutdown
{
  private readonly logger = new Logger(FailOpenThrottlerStorage.name);
  private readonly fallback = new ThrottlerStorageService();
  private readonly redis?: Redis;
  private readonly primary?: ThrottlerStorage;
  private lastLoggedAt = 0;

  constructor(
    config: ConfigService,
    @Optional()
    @Inject(THROTTLER_PRIMARY_STORAGE)
    primary?: ThrottlerStorage,
  ) {
    const redisUrl = config.get('REDIS_URL');
    if (primary) {
      this.primary = primary;
    } else if (redisUrl) {
      this.redis = new Redis(redisUrl, {
        commandTimeout: REDIS_COMMAND_TIMEOUT_MS,
        // Fail immediately while disconnected instead of queueing commands.
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
        retryStrategy: (attempt) => Math.min(attempt * 200, 2_000),
      });
      this.redis.on('error', (error) => this.report(error));
      this.primary = new ThrottlerStorageRedisService(this.redis);
    }
  }

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    if (this.primary) {
      try {
        return await this.primary.increment(
          key,
          ttl,
          limit,
          blockDuration,
          throttlerName,
        );
      } catch (error) {
        this.report(error);
      }
    }
    return this.fallback.increment(
      key,
      ttl,
      limit,
      blockDuration,
      throttlerName,
    );
  }

  private report(error: unknown): void {
    const now = Date.now();
    if (now - this.lastLoggedAt < LOG_INTERVAL_MS) return;
    this.lastLoggedAt = now;
    this.logger.error(
      `Redis throttler storage unavailable, counting per instance in memory: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  async onApplicationShutdown(): Promise<void> {
    this.fallback.onApplicationShutdown?.();
    if (!this.redis) return;
    await this.redis.quit().catch(() => this.redis?.disconnect());
  }
}
