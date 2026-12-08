import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { cpus } from 'node:os';
import { join } from 'node:path';

import {
  BadRequestException,
  GatewayTimeoutException,
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  Optional,
  PayloadTooLargeException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { ConcurrencyGate } from '@/core/jobs/concurrency-gate';

import type { SvgRenderResponse } from './svg-render.child';
import type { SvgRenderRequest } from './svg-render';

/** Overrides the child script; used by tests to stand in a misbehaving one. */
export const SVG_RENDER_SCRIPT = Symbol('SVG_RENDER_SCRIPT');

/** Only what the rasteriser needs: the child must not inherit our secrets. */
const CHILD_ENV_KEYS = [
  'PATH',
  'SystemRoot',
  'HOME',
  'LANG',
  'TMPDIR',
  'TEMP',
  'FONTCONFIG_PATH',
  'FONTCONFIG_FILE',
  'XDG_DATA_DIRS',
];

/**
 * Rasterises SVG in a child process with a hard wall-clock deadline
 * (SIGKILL), a bounded number of concurrent children and a bounded queue. The
 * deadline starts when the child is spawned, so time spent waiting for a slot
 * does not count against the conversion.
 */
@Injectable()
export class SvgRasteriserService implements OnModuleDestroy {
  private readonly logger = new Logger(SvgRasteriserService.name);
  private readonly script: string;
  private readonly gate: ConcurrencyGate;
  private readonly children = new Set<ChildProcess>();

  constructor(
    private readonly config: ConfigService,
    @Optional() @Inject(SVG_RENDER_SCRIPT) script?: string,
  ) {
    this.script = script ?? join(__dirname, 'svg-render.child.js');
    const configured = this.config.get('CONVERT_POOL_SIZE');
    this.gate = new ConcurrencyGate(
      configured > 0 ? configured : Math.max(1, Math.min(4, cpus().length - 1)),
      this.config.get('CONVERT_QUEUE_LIMIT'),
    );
  }

  onModuleDestroy() {
    for (const child of this.children) child.kill('SIGKILL');
  }

  async render(request: SvgRenderRequest): Promise<Buffer> {
    await this.gate.acquire();
    try {
      return await this.run(request);
    } finally {
      this.gate.release();
    }
  }

  private run(request: SvgRenderRequest): Promise<Buffer> {
    const env: Record<string, string> = {};
    for (const key of CHILD_ENV_KEYS) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }

    return new Promise<Buffer>((resolve, reject) => {
      const child = fork(this.script, [], {
        serialization: 'advanced',
        execArgv: [],
        env,
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      this.children.add(child);

      let stderr = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 4096) stderr += chunk.toString();
      });

      let settled = false;
      const settle = (done: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.children.delete(child);
        if (child.exitCode === null) child.kill('SIGKILL');
        done();
      };

      const timer = setTimeout(() => {
        this.logger.warn(
          `SVG rasteriser exceeded ${request.timeoutSeconds}s and was killed`,
        );
        settle(() =>
          reject(new GatewayTimeoutException('Conversion timed out')),
        );
      }, request.timeoutSeconds * 1000);

      child.once('message', (message: SvgRenderResponse) => {
        settle(() => {
          if (message.ok) return resolve(Buffer.from(message.output));
          if (message.status === 413) {
            return reject(new PayloadTooLargeException(message.message));
          }
          if (message.status === 400) {
            return reject(new BadRequestException(message.message));
          }
          this.logger.error(`SVG rasteriser failed: ${message.message}`);
          reject(new UnprocessableEntityException('Failed to convert image'));
        });
      });

      child.once('error', (error) => {
        settle(() => {
          this.logger.error(`SVG rasteriser could not start: ${error.message}`);
          reject(new UnprocessableEntityException('Failed to convert image'));
        });
      });

      child.once('close', (code, signal) => {
        settle(() => {
          this.logger.error(
            `SVG rasteriser died (code ${code}, signal ${signal}): ${stderr.trim().slice(0, 500)}`,
          );
          reject(
            new UnprocessableEntityException(
              'The file is too complex to convert',
            ),
          );
        });
      });

      child.send(request, (error) => {
        if (error) {
          settle(() =>
            reject(new UnprocessableEntityException('Failed to convert image')),
          );
        }
      });
    });
  }
}
