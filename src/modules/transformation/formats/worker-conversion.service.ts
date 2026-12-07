import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

import {
  GatewayTimeoutException,
  HttpException,
  Injectable,
  Logger,
} from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';

import type { ConversionResponse } from './conversion.worker';
import type { FileFormat } from './format.types';

@Injectable()
export class WorkerConversionService {
  private readonly logger = new Logger(WorkerConversionService.name);

  constructor(private readonly config: ConfigService) {}

  convert(
    sourceFormat: FileFormat,
    targetFormat: FileFormat,
    buffer: Buffer,
  ): Promise<Buffer> {
    const timeoutMs = this.config.get('CONVERT_TIMEOUT_SECONDS') * 1000;

    return new Promise<Buffer>((resolve, reject) => {
      const worker = new Worker(join(__dirname, 'conversion.worker.js'));
      let settled = false;

      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
        void worker.terminate();
      };

      const timer = setTimeout(() => {
        settle(() =>
          reject(new GatewayTimeoutException('Conversion timed out')),
        );
      }, timeoutMs);

      worker.once('message', (response: ConversionResponse) => {
        settle(() => {
          if (response.ok) {
            resolve(Buffer.from(response.output));
            return;
          }

          if (response.status >= 500) {
            this.logger.error(`Conversion worker failed: ${response.message}`);
          }
          const error = new HttpException(
            response.status >= 500 ? 'Conversion failed' : response.message,
            response.status,
          );
          Object.assign(error, { errorCode: response.name });
          reject(error);
        });
      });

      worker.once('error', (error) => {
        settle(() => reject(error));
      });

      worker.postMessage({ sourceFormat, targetFormat, buffer });
    });
  }
}
