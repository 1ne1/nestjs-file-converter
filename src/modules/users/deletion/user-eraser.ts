import { Injectable, Logger } from '@nestjs/common';

/**
 * One step of erasing a user's data. Every module that stores personal data
 * registers an eraser; steps must be idempotent because jobs are retried.
 */
export interface UserEraser {
  readonly name: string;
  /** Lower runs first. The profile tombstone runs last (order 100). */
  readonly order: number;
  erase(userId: string): Promise<void>;
}

@Injectable()
export class UserErasureRegistry {
  private readonly logger = new Logger(UserErasureRegistry.name);
  private readonly erasers: UserEraser[] = [];

  register(eraser: UserEraser): void {
    this.erasers.push(eraser);
    this.erasers.sort((a, b) => a.order - b.order);
    this.logger.log(`Registered user eraser "${eraser.name}"`);
  }

  list(): readonly UserEraser[] {
    return this.erasers;
  }

  async eraseAll(userId: string): Promise<void> {
    for (const eraser of this.erasers) {
      await eraser.erase(userId);
    }
  }
}
