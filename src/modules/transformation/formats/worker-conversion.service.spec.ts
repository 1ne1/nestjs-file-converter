import {
  GatewayTimeoutException,
  HttpException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';

const run = jest.fn();
const destroy = jest.fn();
const constructed: unknown[] = [];

jest.mock('piscina', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation((options: unknown) => {
    constructed.push(options);
    return { run, destroy };
  }),
}));

import { WorkerConversionService } from './worker-conversion.service';

describe('WorkerConversionService', () => {
  const settings: Record<string, number> = {
    CONVERT_TIMEOUT_SECONDS: 30,
    CONVERT_POOL_SIZE: 3,
    CONVERT_QUEUE_LIMIT: 8,
    CONVERT_WORKER_MAX_MEMORY_MB: 128,
  };
  let service: WorkerConversionService;

  beforeEach(() => {
    jest.clearAllMocks();
    constructed.length = 0;
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    service = new WorkerConversionService({
      get: (key: string) => settings[key],
    } as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('builds a bounded pool: threads, queue limit and per-worker memory', () => {
    expect(constructed[0]).toMatchObject({
      maxThreads: 3,
      maxQueue: 8,
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
  });

  it('falls back to an automatic pool size when none is configured', () => {
    settings.CONVERT_POOL_SIZE = 0;
    try {
      new WorkerConversionService({ get: (k: string) => settings[k] } as never);
      const options = constructed[1] as { maxThreads: number };
      expect(options.maxThreads).toBeGreaterThanOrEqual(1);
      expect(options.maxThreads).toBeLessThanOrEqual(4);
    } finally {
      settings.CONVERT_POOL_SIZE = 3;
    }
  });

  it('resolves with the converted buffer', async () => {
    run.mockResolvedValue({ ok: true, output: Buffer.from('out') });

    await expect(
      service.convert('csv', 'json', Buffer.from('in')),
    ).resolves.toEqual(Buffer.from('out'));

    expect(run).toHaveBeenCalledWith(
      { sourceFormat: 'csv', targetFormat: 'json', buffer: Buffer.from('in') },
      expect.objectContaining({ signal: expect.anything() }),
    );
  });

  it('turns a worker-reported client error into an HttpException with its errorCode', async () => {
    run.mockResolvedValue({
      ok: false,
      status: 400,
      name: 'BadRequestException',
      message: 'bad input',
    });

    const error = await service
      .convert('csv', 'json', Buffer.from('x'))
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(400);
    expect((error as HttpException).message).toBe('bad input');
    expect((error as { errorCode: string }).errorCode).toBe(
      'BadRequestException',
    );
  });

  it('hides internal messages of worker-reported 5xx errors', async () => {
    run.mockResolvedValue({
      ok: false,
      status: 500,
      name: 'TypeError',
      message: 'secret internals',
    });

    const error = (await service
      .convert('csv', 'json', Buffer.from('x'))
      .catch((e: unknown) => e)) as HttpException;

    expect(error.getStatus()).toBe(500);
    expect(error.message).toBe('Conversion failed');
  });

  it('aborts the task and answers 504 when the timeout elapses', async () => {
    jest.useFakeTimers();
    run.mockImplementation(
      (_task: unknown, { signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () =>
            reject(new Error('The task has been aborted')),
          );
        }),
    );

    const promise = service.convert('csv', 'json', Buffer.from('x'));
    const assertion = expect(promise).rejects.toBeInstanceOf(
      GatewayTimeoutException,
    );
    await jest.advanceTimersByTimeAsync(30_000);
    await assertion;
  });

  it('answers 503 conversion_busy when the queue is full', async () => {
    run.mockRejectedValue(new Error('Task queue is at limit'));

    const error = (await service
      .convert('csv', 'json', Buffer.from('x'))
      .catch((e: unknown) => e)) as ServiceUnavailableException;

    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(error.getResponse()).toMatchObject({ code: 'conversion_busy' });
  });

  it('answers 422 when a worker exceeds its memory limit', async () => {
    run.mockRejectedValue(
      Object.assign(new Error('oom'), { code: 'ERR_WORKER_OUT_OF_MEMORY' }),
    );

    await expect(
      service.convert('csv', 'json', Buffer.from('x')),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it('rethrows unexpected pool errors (and wraps non-errors)', async () => {
    run.mockRejectedValueOnce(new Error('weird'));
    await expect(
      service.convert('csv', 'json', Buffer.from('x')),
    ).rejects.toThrow('weird');

    run.mockRejectedValueOnce('string failure');
    await expect(
      service.convert('csv', 'json', Buffer.from('x')),
    ).rejects.toThrow('string failure');
  });

  it('destroys the pool on shutdown', async () => {
    await service.onModuleDestroy();
    expect(destroy).toHaveBeenCalled();
  });
});
