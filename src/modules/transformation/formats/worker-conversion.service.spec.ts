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

  describe('queueing', () => {
    // A pool of one thread, a deadline of 1s and tasks that take 0.7s.
    const slowRun = () =>
      run.mockImplementation(
        (_request: unknown, { signal }: { signal: AbortSignal }) =>
          new Promise((resolve, reject) => {
            const timer = setTimeout(
              () => resolve({ ok: true, output: new Uint8Array([1]) }),
              700,
            );
            signal.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new Error('aborted'));
            });
          }),
      );
    const small = () => {
      settings.CONVERT_POOL_SIZE = 1;
      settings.CONVERT_QUEUE_LIMIT = 1;
      settings.CONVERT_TIMEOUT_SECONDS = 1;
      return new WorkerConversionService({
        get: (k: string) => settings[k],
      } as never);
    };
    afterEach(() => {
      settings.CONVERT_POOL_SIZE = 3;
      settings.CONVERT_QUEUE_LIMIT = 8;
      settings.CONVERT_TIMEOUT_SECONDS = 30;
    });

    it('does not count the time spent waiting for a thread against the deadline', async () => {
      jest.useFakeTimers();
      const queued = small();
      slowRun();

      const first = queued.convert('csv', 'json', Buffer.from('a'));
      const second = queued.convert('csv', 'json', Buffer.from('b'));
      // The second waits 0.7s and then runs 0.7s: 1.4s in all, over the 1s
      // deadline, yet it must succeed because its own run is under 1s.
      await jest.advanceTimersByTimeAsync(700);
      await jest.advanceTimersByTimeAsync(700);

      await expect(first).resolves.toBeInstanceOf(Buffer);
      await expect(second).resolves.toBeInstanceOf(Buffer);
      expect(run).toHaveBeenCalledTimes(2);
    });

    it('still aborts a conversion that itself overruns the deadline', async () => {
      jest.useFakeTimers();
      const queued = small();
      run.mockImplementation(
        (_request: unknown, { signal }: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) =>
            signal.addEventListener('abort', () =>
              reject(new Error('aborted')),
            ),
          ),
      );

      const pending = queued.convert('csv', 'json', Buffer.from('a'));
      const assertion = expect(pending).rejects.toBeInstanceOf(
        GatewayTimeoutException,
      );
      await jest.advanceTimersByTimeAsync(1001);
      await assertion;
    });

    it('refuses with 503 once the queue is full, and frees the slot afterwards', async () => {
      jest.useFakeTimers();
      const queued = small();
      slowRun();

      const first = queued.convert('csv', 'json', Buffer.from('a'));
      const second = queued.convert('csv', 'json', Buffer.from('b'));
      await expect(
        queued.convert('csv', 'json', Buffer.from('c')),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);

      await jest.advanceTimersByTimeAsync(1400);
      await Promise.all([first, second]);
      const again = queued.convert('csv', 'json', Buffer.from('d'));
      await jest.advanceTimersByTimeAsync(700);
      await expect(again).resolves.toBeInstanceOf(Buffer);
    });
  });

  it('destroys the pool on shutdown', async () => {
    await service.onModuleDestroy();
    expect(destroy).toHaveBeenCalled();
  });
});
