import {
  CanActivate,
  ExecutionContext,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { FastifyRequest } from 'fastify';

import { ConfigService } from '@/core/config/config.service';
import type { JwtClaims } from './jwt-claims';
import { UserStatus } from '@/generated/prisma/client';
import { UsersService } from '@/modules/users/users.service';

export interface AuthenticatedUser {
  id: string;
  email: string;
}

export const ALLOW_DELETING_KEY = 'auth:allowDeleting';

/**
 * Lets a user whose account is DELETING through the guard on this route, so a
 * client whose deletion was accepted can still learn its job (idempotent
 * replay, status). Everything else keeps requiring an ACTIVE account.
 */
export const AllowDeleting = () => SetMetadata(ALLOW_DELETING_KEY, true);

export type AuthenticatedRequest = FastifyRequest & { user: AuthenticatedUser };

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly users: UsersService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = request.cookies['access_token'];

    if (!token) {
      throw new UnauthorizedException();
    }

    const payload = await this.jwt
      .verifyAsync<JwtClaims>(token, {
        secret: this.config.get('JWT_ACCESS_SECRET'),
        issuer: this.config.get('JWT_ISSUER'),
        audience: this.config.get('JWT_AUDIENCE'),
      })
      .catch(() => null);

    if (!payload || payload.typ !== 'access') {
      throw new UnauthorizedException();
    }

    const user = await this.users.findById(payload.sub);

    const allowDeleting = this.reflector.getAllAndOverride<boolean>(
      ALLOW_DELETING_KEY,
      [context.getHandler(), context.getClass()],
    );
    const admitted =
      user?.status === UserStatus.ACTIVE ||
      (allowDeleting === true && user?.status === UserStatus.DELETING);
    if (!user || !admitted) {
      throw new UnauthorizedException();
    }

    request.user = { id: user.id, email: user.email };

    return true;
  }
}
