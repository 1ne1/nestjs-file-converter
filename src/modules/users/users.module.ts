import { Global, Module } from '@nestjs/common';

import { AdminUsersController } from './admin-users.controller';
import {
  AvatarPrefixEraser,
  ChallengesEraser,
  PhotoEraser,
  ProfileTombstoneEraser,
  RolesEraser,
} from './deletion/user-erasers';
import { UserErasureRegistry } from './deletion/user-eraser';
import { UserDeletionService } from './deletion/user-deletion.service';
import { UserDeletionWorker } from './deletion/user-deletion.worker';
import { UserPhotoService } from './user-photo.service';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

@Global()
@Module({
  controllers: [UsersController, AdminUsersController],
  providers: [
    UsersService,
    UserPhotoService,
    UserDeletionService,
    UserDeletionWorker,
    UserErasureRegistry,
    PhotoEraser,
    RolesEraser,
    ChallengesEraser,
    ProfileTombstoneEraser,
    AvatarPrefixEraser,
  ],
  exports: [UsersService, UserErasureRegistry],
})
export class UsersModule {}
