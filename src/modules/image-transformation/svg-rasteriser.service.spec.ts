import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConfigService } from '@/core/config/config.service';

import { SvgRasteriserService } from './svg-rasteriser.service';
import type { SvgRenderRequest } from './svg-render';

const FAKE = join(__dirname, '../../../test/fixtures/svg-render-fake.cjs');

function pidIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

async function until(check: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
}

describe('SvgRasteriserService (real child processes)', () => {
  let poolSize = 2;
  let queueLimit = 8;
  const services: SvgRasteriserService[] = [];

  const make = () => {
    const config = {
      get: (key: string) =>
        key === 'CONVERT_POOL_SIZE' ? poolSize : queueLimit,
    } as unknown as ConfigService;
    const service = new SvgRasteriserService(config, FAKE);
    services.push(service);
    return service;
  };

  const request = (
    behaviour: string,
    timeoutSeconds = 5,
  ): SvgRenderRequest => ({
    svg: Buffer.from('<svg/>'),
    embeddedImages: [],
    targetFormat: 'png',
    background: behaviour,
    maxWidth: 4096,
    maxHeight: 4096,
    defaultWidth: 800,
    defaultHeight: 600,
    timeoutSeconds,
  });

  beforeEach(() => {
    poolSize = 2;
    queueLimit = 8;
  });
  afterEach(() => {
    for (const s of services.splice(0)) s.onModuleDestroy();
  });

  it('returns what the child renders', async () => {
    const out = await make().render(request('ok'));
    expect(out.toString()).toBe('ok');
  });

  it('kills a child that overruns the deadline and answers 504', async () => {
    const pidFile = join(mkdtempSync(join(tmpdir(), 'svg-')), 'pid');
    const started = Date.now();

    await expect(
      make().render(request(`hang|${pidFile}`, 1)),
    ).rejects.toMatchObject({ status: 504 });

    expect(Date.now() - started).toBeLessThan(2500);
    expect(existsSync(pidFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(await until(() => pidIsGone(pid))).toBe(true);
  });

  it('maps a child that dies without answering to 422', async () => {
    await expect(make().render(request('crash'))).rejects.toMatchObject({
      status: 422,
    });
  });

  it.each([
    [400, 400],
    [413, 413],
    [500, 422],
  ])('maps a child reporting %i to %i', async (reported, expected) => {
    await expect(
      make().render(request(`status|${reported}`)),
    ).rejects.toMatchObject({ status: expected });
  });

  it('does not hand the child our environment', async () => {
    process.env.SVG_SPEC_SECRET = 'hunter2';
    try {
      const out = await make().render(request('env'));
      const keys = JSON.parse(out.toString()) as string[];
      expect(keys).not.toContain('SVG_SPEC_SECRET');
      expect(keys).not.toContain('DATABASE_URL');
    } finally {
      delete process.env.SVG_SPEC_SECRET;
    }
  });

  it('runs at most CONVERT_POOL_SIZE children and refuses past the queue limit', async () => {
    poolSize = 1;
    queueLimit = 1;
    const service = make();

    const first = service.render(request('sleep|300'));
    const second = service.render(request('sleep|300'));
    await expect(service.render(request('sleep|300'))).rejects.toMatchObject({
      status: 503,
      response: expect.objectContaining({ code: 'conversion_busy' }),
    });
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);

    // The slots were released: new work is accepted again.
    await expect(service.render(request('ok'))).resolves.toBeDefined();
  });

  it('does not count time spent queued against the deadline', async () => {
    poolSize = 1;
    const service = make();

    // Each takes 0.7s of a 1s deadline; the second also waits 0.7s in line.
    const results = await Promise.all([
      service.render(request('sleep|700', 1)),
      service.render(request('sleep|700', 1)),
    ]);
    expect(results.map(String)).toEqual(['done', 'done']);
  });

  it('kills running children on shutdown', async () => {
    const pidFile = join(mkdtempSync(join(tmpdir(), 'svg-')), 'pid');
    const service = make();
    const pending = service.render(request(`hang|${pidFile}`, 30));
    pending.catch(() => undefined);

    expect(await until(() => existsSync(pidFile))).toBe(true);
    service.onModuleDestroy();
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(await until(() => pidIsGone(pid))).toBe(true);
    await expect(pending).rejects.toBeDefined();
  });
});
