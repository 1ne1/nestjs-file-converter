import { UnauthorizedException } from '@nestjs/common';

import { UserStatus } from '@/generated/prisma/client';

import { JwtAuthGuard } from './jwt-auth.guard';

function makeContext(cookies: Record<string, string>) {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ cookies }),
    }),
    getHandler: () => undefined,
    getClass: () => undefined,
  } as any;
}

describe('JwtAuthGuard', () => {
  let jwt: any;
  let config: any;
  let users: any;
  let guard: JwtAuthGuard;
  let reflector: any;

  beforeEach(() => {
    jwt = { verifyAsync: jest.fn() };
    config = {
      get: jest.fn(
        (key: string) =>
          ({
            JWT_ACCESS_SECRET: 'access-secret',
            JWT_ISSUER: 'iss',
            JWT_AUDIENCE: 'aud',
          })[key],
      ),
    };
    users = { findById: jest.fn() };
    reflector = { getAllAndOverride: jest.fn().mockReturnValue(undefined) };
    guard = new JwtAuthGuard(jwt, config, users, reflector);
  });

  it('throws UnauthorizedException when the access token cookie is missing', async () => {
    const context = makeContext({});

    await expect(guard.canActivate(context)).rejects.toThrow(
      UnauthorizedException,
    );
    expect(jwt.verifyAsync).not.toHaveBeenCalled();
  });

  it('throws UnauthorizedException when the token fails verification', async () => {
    jwt.verifyAsync.mockRejectedValue(new Error('invalid'));
    const context = makeContext({ access_token: 'bad-token' });

    await expect(guard.canActivate(context)).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('throws UnauthorizedException when the user does not exist', async () => {
    jwt.verifyAsync.mockResolvedValue({ sub: 'user-1', typ: 'access' });
    users.findById.mockResolvedValue(null);
    const context = makeContext({ access_token: 'good-token' });

    await expect(guard.canActivate(context)).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('throws UnauthorizedException when the user is blocked', async () => {
    jwt.verifyAsync.mockResolvedValue({ sub: 'user-1', typ: 'access' });
    users.findById.mockResolvedValue({
      id: 'user-1',
      email: 'a@example.com',
      status: UserStatus.BLOCKED,
    });
    const context = makeContext({ access_token: 'good-token' });

    await expect(guard.canActivate(context)).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('throws UnauthorizedException when the user is deleted', async () => {
    jwt.verifyAsync.mockResolvedValue({ sub: 'user-1', typ: 'access' });
    users.findById.mockResolvedValue({
      id: 'user-1',
      email: 'a@example.com',
      status: UserStatus.DELETED,
    });
    const context = makeContext({ access_token: 'good-token' });

    await expect(guard.canActivate(context)).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('sets request.user and allows the request through for an active user', async () => {
    jwt.verifyAsync.mockResolvedValue({ sub: 'user-1', typ: 'access' });
    users.findById.mockResolvedValue({
      id: 'user-1',
      email: 'a@example.com',
      status: UserStatus.ACTIVE,
    });
    const request: any = { cookies: { access_token: 'good-token' } };
    const context = {
      switchToHttp: () => ({ getRequest: () => request }),
      getHandler: () => undefined,
      getClass: () => undefined,
    } as any;

    expect(await guard.canActivate(context)).toBe(true);
    expect(request.user).toEqual({ id: 'user-1', email: 'a@example.com' });
  });

  it('passes the configured access secret to verifyAsync', async () => {
    jwt.verifyAsync.mockResolvedValue({ sub: 'user-1', typ: 'access' });
    users.findById.mockResolvedValue({
      id: 'user-1',
      email: 'a@example.com',
      status: UserStatus.ACTIVE,
    });
    const context = makeContext({ access_token: 'good-token' });

    await guard.canActivate(context);

    expect(jwt.verifyAsync).toHaveBeenCalledWith('good-token', {
      secret: 'access-secret',
      issuer: 'iss',
      audience: 'aud',
    });
  });

  it('rejects a token that is not an access token (e.g. a refresh token)', async () => {
    jwt.verifyAsync.mockResolvedValue({ sub: 'user-1', typ: 'refresh' });
    const context = makeContext({ access_token: 'refresh-as-access' });

    await expect(guard.canActivate(context)).rejects.toThrow(
      UnauthorizedException,
    );
    expect(users.findById).not.toHaveBeenCalled();
  });

  describe('DELETING users', () => {
    const arrange = () => {
      jwt.verifyAsync.mockResolvedValue({ sub: 'u1', typ: 'access' });
      users.findById.mockResolvedValue({
        id: 'u1',
        email: 'a@b.c',
        status: UserStatus.DELETING,
      });
    };

    it('are rejected by default', async () => {
      arrange();
      await expect(
        guard.canActivate(makeContext({ access_token: 't' })),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('are admitted on routes marked AllowDeleting', async () => {
      arrange();
      reflector.getAllAndOverride.mockReturnValue(true);
      await expect(
        guard.canActivate(makeContext({ access_token: 't' })),
      ).resolves.toBe(true);
    });

    it('DELETED users are rejected even on AllowDeleting routes', async () => {
      jwt.verifyAsync.mockResolvedValue({ sub: 'u1', typ: 'access' });
      users.findById.mockResolvedValue({
        id: 'u1',
        status: UserStatus.DELETED,
      });
      reflector.getAllAndOverride.mockReturnValue(true);
      await expect(
        guard.canActivate(makeContext({ access_token: 't' })),
      ).rejects.toThrow(UnauthorizedException);
    });
  });
});
