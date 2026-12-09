import { randomBytes, randomInt } from 'node:crypto';

import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import * as argon2 from 'argon2';

import { PrismaService } from '@/core/database/prisma.service';
import {
  ChallengeMethod,
  ChallengePurpose,
  EmailChallenge,
  Prisma,
} from '@/generated/prisma/client';

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 60 * 1000;

export interface CreateChallengeParams {
  purpose: ChallengePurpose;
  method: ChallengeMethod;
  email: string;
  userId?: string;
  metadata?: Prisma.InputJsonValue;
  ttlMs?: number;
  maxAttempts?: number;
}

export interface CreateChallengeResult {
  challengeId: string;
  secret: string;
}

@Injectable()
export class ChallengeService {
  constructor(private readonly prisma: PrismaService) {}

  async create(params: CreateChallengeParams): Promise<CreateChallengeResult> {
    const { purpose, method, email, userId, metadata } = params;

    const recentChallenge = await this.prisma.emailChallenge.findFirst({
      where: {
        email,
        purpose,
        createdAt: { gt: new Date(Date.now() - RESEND_COOLDOWN_MS) },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (recentChallenge) {
      throw new HttpException(
        'Please wait before requesting another code',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const secret =
      method === ChallengeMethod.OTP
        ? randomInt(0, 1_000_000).toString().padStart(6, '0')
        : randomBytes(32).toString('base64url');

    const secretHash = await argon2.hash(secret);

    const challenge = await this.prisma.emailChallenge.create({
      data: {
        purpose,
        method,
        email,
        secretHash,
        userId,
        metadata,
        maxAttempts: params.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
        expiresAt: new Date(Date.now() + (params.ttlMs ?? DEFAULT_TTL_MS)),
      },
    });

    return { challengeId: challenge.id, secret };
  }

  /**
   * Forgets an unconsumed challenge whose code never reached the user (the
   * mail failed), so retrying is not held up by the resend cooldown.
   */
  async discard(challengeId: string): Promise<void> {
    await this.prisma.emailChallenge.deleteMany({
      where: { id: challengeId, consumedAt: null },
    });
  }

  /**
   * Checks the secret and counts the attempt, but does not consume the
   * challenge. The attempt is committed on its own so a caller that later
   * rolls back a surrounding transaction cannot reset the brute-force budget.
   */
  async check(challengeId: string, secret: string): Promise<EmailChallenge> {
    const challenge = await this.prisma.emailChallenge.findUnique({
      where: { id: challengeId },
    });

    if (
      !challenge ||
      challenge.consumedAt ||
      challenge.expiresAt < new Date()
    ) {
      throw new BadRequestException('Invalid or expired code');
    }

    await this.claimAttempt(challenge);

    if (!(await argon2.verify(challenge.secretHash, secret))) {
      throw new BadRequestException('Invalid or expired code');
    }

    return { ...challenge, attempts: challenge.attempts + 1 };
  }

  /**
   * Single-use: only one concurrent request can flip consumedAt. Runs on the
   * caller's transaction so consumption commits (or rolls back) together with
   * the action the challenge authorised.
   */
  async consume(
    db: Pick<Prisma.TransactionClient, 'emailChallenge'>,
    challengeId: string,
    metadata?: Prisma.InputJsonValue,
  ): Promise<void> {
    const consumed = await db.emailChallenge.updateMany({
      where: { id: challengeId, consumedAt: null },
      data: { consumedAt: new Date(), ...(metadata ? { metadata } : {}) },
    });
    if (consumed.count !== 1) {
      throw new BadRequestException('Invalid or expired code');
    }
  }

  /**
   * For idempotent replays: returns an already consumed challenge when the
   * secret still matches (each try counts against the attempt budget), or
   * null when the challenge is unknown, unconsumed or the secret is wrong.
   */
  async findConsumed(
    challengeId: string,
    secret: string,
  ): Promise<EmailChallenge | null> {
    const challenge = await this.prisma.emailChallenge.findUnique({
      where: { id: challengeId },
    });
    if (!challenge?.consumedAt) return null;

    const claimed = await this.prisma.emailChallenge.updateMany({
      where: { id: challengeId, attempts: { lt: challenge.maxAttempts } },
      data: { attempts: { increment: 1 } },
    });
    if (claimed.count !== 1) return null;

    return (await argon2.verify(challenge.secretHash, secret))
      ? challenge
      : null;
  }

  async verify(challengeId: string, secret: string): Promise<EmailChallenge> {
    const challenge = await this.check(challengeId, secret);
    await this.consume(this.prisma, challengeId);
    return { ...challenge, consumedAt: new Date() };
  }

  /** Claims an attempt atomically *before* the secret is checked. */
  private async claimAttempt(challenge: EmailChallenge): Promise<void> {
    const claimed = await this.prisma.emailChallenge.updateMany({
      where: {
        id: challenge.id,
        consumedAt: null,
        attempts: { lt: challenge.maxAttempts },
        expiresAt: { gt: new Date() },
      },
      data: { attempts: { increment: 1 } },
    });

    if (claimed.count !== 1) {
      throw new BadRequestException(
        challenge.attempts >= challenge.maxAttempts
          ? 'Attempt limit exceeded'
          : 'Invalid or expired code',
      );
    }
  }
}
