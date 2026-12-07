import { Global, Module } from '@nestjs/common';

import { ConfigModule } from '@/core/config/config.module';

import { StorageCleanupService } from './storage-cleanup.service';
import { StorageService } from './storage.service';

@Global()
@Module({
  imports: [ConfigModule],
  providers: [StorageService, StorageCleanupService],
  exports: [StorageService, StorageCleanupService],
})
export class StorageModule {}
