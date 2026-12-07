import { Global, Module } from '@nestjs/common';

import { SignedCursorService } from './signed-cursor.service';

@Global()
@Module({
  providers: [SignedCursorService],
  exports: [SignedCursorService],
})
export class PaginationModule {}
