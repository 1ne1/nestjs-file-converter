import { Injectable, OnModuleInit } from '@nestjs/common';

import { PrismaService } from '@/core/database/prisma.service';
import { StorageService } from '@/core/storage/storage.service';
import {
  UserEraser,
  UserErasureRegistry,
} from '@/modules/users/deletion/user-eraser';

const BATCH_SIZE = 100;

/** Erases a user's saved conversion results and history rows. */
@Injectable()
export class HistoryUserEraser implements UserEraser, OnModuleInit {
  readonly name = 'transformation-history';
  readonly order = 10;

  constructor(
    private readonly registry: UserErasureRegistry,
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  onModuleInit() {
    this.registry.register(this);
  }

  async erase(userId: string): Promise<void> {
    // Objects first, rows second: a failure leaves rows that point at the
    // remaining objects, so the retry finds and removes them.
    for (;;) {
      const batch = await this.prisma.transformationHistory.findMany({
        where: { userId },
        select: { id: true, fileId: true },
        take: BATCH_SIZE,
      });
      if (batch.length === 0) return;

      for (const record of batch) {
        if (record.fileId) {
          await this.storage.delete(record.fileId);
        }
      }
      await this.prisma.transformationHistory.deleteMany({
        where: { id: { in: batch.map((record) => record.id) } },
      });
    }
  }
}
