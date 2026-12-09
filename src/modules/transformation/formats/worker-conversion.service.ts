import { cpus } from 'node:os';
import { join } from 'node:path';

import {
  GatewayTimeoutException,
  HttpException,
  Injectable,
  Logger,
  OnModuleDestroy,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Piscina from 'piscina';

import { ConfigService } from '@/core/config/config.service';
import { ConcurrencyGate } from '@/core/jobs/concurrency-gate';

import type {
  ConversionRequest,
  ConversionResponse,
} from './conversion.worker';
import type { FileFormat } from './format.types';

/**
 * Runs conversions on a fixed-size pool of worker threads. The pool bounds
 * concurrency (CPU), memory per worker (resourceLimits) and backlog (queue
 * limit), so a burst of uploads degrades into fast 503s instead of an OOM.
 */
@Injectable()
export class WorkerConversionService implements OnModuleDestroy {
  private readonly logger = new Logger(WorkerConversionService.name);
  private readonly pool: Piscina;
  private readonly gate: ConcurrencyGate;

  constructor(private readonly config: ConfigService) {
    const configured = this.config.get('CONVERT_POOL_SIZE');
    const threads = configured > 0 ? configured : defaultPoolSize();

    // The gate, not the pool's queue, bounds the backlog: a request only
    // reaches the pool when a thread is free, so its deadline measures the
    // conversion and not the time spent waiting behind other uploads.
    this.gate = new ConcurrencyGate(
      threads,
      this.config.get('CONVERT_QUEUE_LIMIT'),
    );

    this.pool = new Piscina({
      filename: join(__dirname, 'conversion.worker.js'),
      minThreads: 1,
      maxThreads: threads,
      maxQueue: this.config.get('CONVERT_QUEUE_LIMIT'),
      resourceLimits: {
        maxOldGenerationSizeMb: this.config.get('CONVERT_WORKER_MAX_MEMORY_MB'),
      },
    });
  }

  async onModuleDestroy() {
    await this.pool.destroy();
  }

  async convert(
    sourceFormat: FileFormat,
    targetFormat: FileFormat,
    buffer: Buffer,
  ): Promise<Buffer> {
    await this.gate.acquire();

    const timeoutMs = this.config.get('CONVERT_TIMEOUT_SECONDS') * 1000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const request: ConversionRequest = { sourceFormat, targetFormat, buffer };

    let response: ConversionResponse;
    try {
      response = (await this.pool.run(request, {
        signal: controller.signal,
      })) as ConversionResponse;
    } catch (error) {
      throw this.translate(error, controller.signal.aborted);
    } finally {
      clearTimeout(timer);
      this.gate.release();
    }

    if (response.ok) {
      return Buffer.from(response.output);
    }

    if (response.status >= 500) {
      this.logger.error(`Conversion worker failed: ${response.message}`);
    }
    const error = new HttpException(
      response.status >= 500 ? 'Conversion failed' : response.message,
      response.status,
    );
    Object.assign(error, { errorCode: response.name });
    throw error;
  }

  private translate(error: unknown, timedOut: boolean): Error {
    if (timedOut) {
      return new GatewayTimeoutException('Conversion timed out');
    }

    const message = error instanceof Error ? error.message : String(error);
    const code = (error as { code?: string } | null)?.code;

    if (message === 'Task queue is at limit') {
      return new ServiceUnavailableException({
        statusCode: 503,
        code: 'conversion_busy',
        message: 'The conversion service is busy, retry shortly',
      });
    }
    if (code === 'ERR_WORKER_OUT_OF_MEMORY') {
      return new UnprocessableEntityException(
        'The file is too complex to convert within the memory limit',
      );
    }

    this.logger.error(`Conversion pool error: ${message}`);
    return error instanceof Error ? error : new Error(message);
  }
}

function defaultPoolSize(): number {
  return Math.max(1, Math.min(4, cpus().length - 1));
}
