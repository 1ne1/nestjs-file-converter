import { Global, Module } from '@nestjs/common';

import { HistoryUserEraser } from './history-user-eraser';
import { TransformationHistoryCleanupService } from './transformation-history-cleanup.service';
import {
  TransformationHistoryAdminController,
  TransformationHistoryController,
} from './transformation-history.controller';
import { TransformationHistoryService } from './transformation-history.service';
import { TransformationSaveService } from './transformation-save.service';

@Global()
@Module({
  controllers: [
    TransformationHistoryController,
    TransformationHistoryAdminController,
  ],
  providers: [
    TransformationHistoryService,
    TransformationHistoryCleanupService,
    HistoryUserEraser,
    TransformationSaveService,
  ],
  exports: [TransformationHistoryService],
})
export class TransformationHistoryModule {}
