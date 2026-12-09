import { ServiceUnavailableException } from '@nestjs/common';

/**
 * At most `limit` holders at a time, `queueLimit` waiters, and a fast 503 past
 * that. Callers start their deadline after `acquire()` resolves, so time spent
 * waiting for a slot is not charged against the work itself.
 */
export class ConcurrencyGate {
  private readonly waiting: Array<() => void> = [];
  private active = 0;

  constructor(
    private readonly limit: number,
    private readonly queueLimit: number,
  ) {}

  async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    if (this.waiting.length >= this.queueLimit) {
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'conversion_busy',
        message: 'The conversion service is busy, retry shortly',
      });
    }
    // The slot is handed over by release(), which leaves `active` unchanged.
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }

  release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active--;
  }
}
