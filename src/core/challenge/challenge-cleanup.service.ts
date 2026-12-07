import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';

import { PrismaService } from '@/core/database/prisma.service';

/** Challenge rows (pending registrations carry a password hash) must not accumulate. */
@Injectable()
export class ChallengeCleanupService {
  private readonly logger = new Logger(ChallengeCleanupService.name);

  constructor(private readonly prisma: PrismaService) {}

  @Cron(CronExpression.EVERY_HOUR)
  async purge(): Promise<number> {
    try {
      const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const { count } = await this.prisma.emailChallenge.deleteMany({
        where: {
          OR: [{ expiresAt: { lt: cutoff } }, { consumedAt: { lt: cutoff } }],
        },
      });
      if (count > 0) {
        this.logger.log(`Purged ${count} expired/consumed email challenge(s)`);
      }
      return count;
    } catch (error) {
      this.logger.error(
        `Challenge purge failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 0;
    }
  }
}
