import { randomBytes } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';

import type { JwtClaims, JwtTokenType } from '@/core/auth/jwt-claims';
import { ChallengeService } from '@/core/challenge/challenge.service';
import { ConfigService } from '@/core/config/config.service';
import { MailService } from '@/core/mail/mail.service';
import {
  ChallengeMethod,
  ChallengePurpose,
  User,
  UserStatus,
} from '@/generated/prisma/client';
import { UsersService } from '@/modules/users/users.service';

import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}

export type RegisterResult =
  | { requiresConfirmation: false; user: User; tokens: AuthTokens }
  | { requiresConfirmation: true; challengeId: string };

export type LoginResult =
  | { requiresConfirmation: false; user: User; tokens: AuthTokens }
  | { requiresConfirmation: true; challengeId: string };

const ACCESS_TOKEN_TTL = '15m';
const REFRESH_TOKEN_TTL = '30d';

let dummyPasswordHash: Promise<string> | undefined;

function getDummyPasswordHash(): Promise<string> {
  dummyPasswordHash ??= argon2.hash(randomBytes(16).toString('hex'));
  return dummyPasswordHash;
}

function invalidCredentials(): UnauthorizedException {
  return new UnauthorizedException({
    statusCode: 401,
    code: 'invalid_credentials',
    message: 'Invalid email or password',
  });
}

interface PendingRegistrationMetadata {
  passwordHash: string;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly users: UsersService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly challenges: ChallengeService,
    private readonly mail: MailService,
  ) {}

  async register(dto: RegisterDto): Promise<RegisterResult> {
    const existing = await this.users.findByEmail(dto.email);

    if (existing) {
      throw new ConflictException('Email already registered');
    }

    const passwordHash = await argon2.hash(dto.password);

    if (!this.config.get('REGISTRATION_EMAIL_CONFIRMATION_ENABLED')) {
      const user = await this.users.create(dto.email, passwordHash);
      this.logger.log(`Registration succeeded for user ${user.id}`);
      return {
        requiresConfirmation: false,
        user,
        tokens: this.issueTokens(user),
      };
    }

    const method = this.config.get(
      'REGISTRATION_CONFIRMATION_METHOD',
    ) as ChallengeMethod;

    const { challengeId, secret } = await this.challenges.create({
      purpose: ChallengePurpose.REGISTRATION,
      method,
      email: dto.email,
      metadata: { passwordHash } satisfies PendingRegistrationMetadata,
    });

    await this.sendRegistrationConfirmationEmail(
      dto.email,
      method,
      challengeId,
      secret,
    );

    return { requiresConfirmation: true, challengeId };
  }

  async confirmRegistration(
    challengeId: string,
    secret: string,
  ): Promise<{ user: User; tokens: AuthTokens }> {
    const challenge = await this.challenges.verify(challengeId, secret);

    if (challenge.purpose !== ChallengePurpose.REGISTRATION) {
      throw new BadRequestException('Invalid or expired code');
    }

    const metadata = challenge.metadata as
      | PendingRegistrationMetadata
      | null
      | undefined;

    if (!metadata?.passwordHash) {
      throw new BadRequestException('Invalid or expired code');
    }

    const existing = await this.users.findByEmail(challenge.email);
    if (existing) {
      throw new ConflictException('Email already registered');
    }

    const user = await this.users.create(
      challenge.email,
      metadata.passwordHash,
    );

    this.logger.log(`Registration confirmed for user ${user.id}`);

    return { user, tokens: this.issueTokens(user) };
  }

  private async sendRegistrationConfirmationEmail(
    email: string,
    method: ChallengeMethod,
    challengeId: string,
    secret: string,
  ): Promise<void> {
    await this.sendChallengeEmail({
      to: email,
      method,
      challengeId,
      secret,
      subject: 'Confirm your registration',
      otpText: (code) =>
        `Your confirmation code is ${code}. It expires in 10 minutes.`,
      linkPath: '/auth/register/confirm',
    });
  }

  async login(dto: LoginDto): Promise<LoginResult> {
    const user = await this.users.findByEmail(dto.email);

    // Always run one argon2 verification so response time does not reveal
    // whether the email exists.
    const passwordMatches = await argon2.verify(
      user?.passwordHash ?? (await getDummyPasswordHash()),
      dto.password,
    );

    if (!user || !passwordMatches || user.status !== UserStatus.ACTIVE) {
      this.logger.warn(
        user && passwordMatches
          ? `Login failed: account not active (user ${user.id})`
          : 'Login failed: invalid credentials',
      );
      throw invalidCredentials();
    }

    if (!this.config.get('LOGIN_EMAIL_CONFIRMATION_ENABLED')) {
      this.logger.log(`Login succeeded for user ${user.id}`);
      return {
        requiresConfirmation: false,
        user,
        tokens: this.issueTokens(user),
      };
    }

    const method = this.config.get(
      'LOGIN_CONFIRMATION_METHOD',
    ) as ChallengeMethod;

    const { challengeId, secret } = await this.challenges.create({
      purpose: ChallengePurpose.LOGIN,
      method,
      email: user.email,
      userId: user.id,
    });

    await this.sendChallengeEmail({
      to: user.email,
      method,
      challengeId,
      secret,
      subject: 'Confirm your login',
      otpText: (code) =>
        `Your login confirmation code is ${code}. It expires in 10 minutes.`,
      linkPath: '/auth/login/confirm',
    });

    return { requiresConfirmation: true, challengeId };
  }

  async confirmLogin(
    challengeId: string,
    secret: string,
  ): Promise<{ user: User; tokens: AuthTokens }> {
    const challenge = await this.challenges.verify(challengeId, secret);

    if (challenge.purpose !== ChallengePurpose.LOGIN || !challenge.userId) {
      throw new BadRequestException('Invalid or expired code');
    }

    const user = await this.users.findById(challenge.userId);

    if (!user || user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedException();
    }

    this.logger.log(`Login confirmed for user ${user.id}`);

    return { user, tokens: this.issueTokens(user) };
  }

  private async sendChallengeEmail(params: {
    to: string;
    method: ChallengeMethod;
    challengeId: string;
    secret: string;
    subject: string;
    otpText: (code: string) => string;
    linkPath: string;
  }): Promise<void> {
    try {
      await this.deliverChallengeEmail(params);
    } catch (error) {
      await this.challenges.discard(params.challengeId).catch(() => undefined);
      throw error;
    }
  }

  private async deliverChallengeEmail(params: {
    to: string;
    method: ChallengeMethod;
    challengeId: string;
    secret: string;
    subject: string;
    otpText: (code: string) => string;
    linkPath: string;
  }): Promise<void> {
    if (params.method === ChallengeMethod.OTP) {
      await this.mail.sendMail({
        to: params.to,
        subject: params.subject,
        text: params.otpText(params.secret),
      });
      return;
    }

    const link = `${this.config.get('APP_BASE_URL')}${params.linkPath}?challengeId=${params.challengeId}&token=${params.secret}`;

    await this.mail.sendMail({
      to: params.to,
      subject: params.subject,
      text: `Click to confirm: ${link}`,
    });
  }

  async refresh(refreshToken: string | undefined): Promise<AuthTokens> {
    if (!refreshToken) {
      throw new UnauthorizedException();
    }

    const payload = await this.jwt
      .verifyAsync<JwtClaims>(refreshToken, {
        secret: this.config.get('JWT_REFRESH_SECRET'),
        issuer: this.config.get('JWT_ISSUER'),
        audience: this.config.get('JWT_AUDIENCE'),
      })
      .catch(() => null);

    if (!payload || payload.typ !== 'refresh') {
      throw new UnauthorizedException();
    }

    const user = await this.users.findById(payload.sub);

    if (!user || user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedException();
    }

    return this.issueTokens(user);
  }

  private issueTokens(user: User): AuthTokens {
    return {
      accessToken: this.signToken(user, 'access', ACCESS_TOKEN_TTL),
      refreshToken: this.signToken(user, 'refresh', REFRESH_TOKEN_TTL),
    };
  }

  private signToken(user: User, typ: JwtTokenType, expiresIn: string): string {
    const claims: JwtClaims = { sub: user.id, email: user.email, typ };

    return this.jwt.sign(claims, {
      secret: this.config.get(
        typ === 'access' ? 'JWT_ACCESS_SECRET' : 'JWT_REFRESH_SECRET',
      ),
      issuer: this.config.get('JWT_ISSUER'),
      audience: this.config.get('JWT_AUDIENCE'),
      expiresIn: expiresIn as never,
    });
  }
}
