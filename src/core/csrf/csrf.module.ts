import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';

import { ConfigModule } from '@/core/config/config.module';

import { CsrfGuard } from './csrf.guard';

@Module({
  imports: [ConfigModule],
  providers: [{ provide: APP_GUARD, useClass: CsrfGuard }],
})
export class CsrfModule {}
