import { Global, Module } from '@nestjs/common';

import { ChallengeCleanupService } from './challenge-cleanup.service';
import { ChallengeService } from './challenge.service';

@Global()
@Module({
  providers: [ChallengeService, ChallengeCleanupService],
  exports: [ChallengeService],
})
export class ChallengeModule {}
