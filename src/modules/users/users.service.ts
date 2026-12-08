import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';

import { ChallengeService } from '@/core/challenge/challenge.service';
import { ConfigService } from '@/core/config/config.service';
import { PrismaService } from '@/core/database/prisma.service';
import { MailService } from '@/core/mail/mail.service';
import { SignedCursorService } from '@/core/pagination/signed-cursor.service';
import {
  ChallengeMethod,
  ChallengePurpose,
  Prisma,
  User,
  UserStatus,
} from '@/generated/prisma/client';
import { AdminInvariantService } from '@/modules/rbac/admin-invariant.service';
import { DEFAULT_USER_ROLE } from '@/modules/rbac/permission-catalog';

import { UserDeletionService } from './deletion/user-deletion.service';

export interface UpdateUserFields {
  displayName?: string;
  email?: string;
  status?: UserStatus;
}

/** The one canonical user representation used by every endpoint. */
export interface SafeProfile {
  id: string;
  email: string;
  displayName: string | null;
  photoUrl: string | null;
  status: UserStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface ListUsersParams {
  cursor?: string;
  limit: number;
  q?: string;
  status?: UserStatus;
  sort: 'createdAt' | 'email';
  order: 'asc' | 'desc';
}

export interface ListUsersResult {
  items: SafeProfile[];
  nextCursor: string | null;
  snapshotAt: string;
}

interface UserCursor extends Record<string, unknown> {
  /** value of the sort column of the last returned row */
  v: string;
  i: string;
  /** upper bound on createdAt so rows created mid-pagination don't shift pages */
  s: string;
  /** sort/order the cursor was issued for */
  k: string;
}

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly challenges: ChallengeService,
    private readonly mail: MailService,
    private readonly adminInvariant: AdminInvariantService,
    private readonly config: ConfigService,
    private readonly cursors: SignedCursorService,
    private readonly deletion: UserDeletionService,
  ) {}

  findByEmail(email: string) {
    return this.prisma.user.findUnique({ where: { email } });
  }

  findById(id: string) {
    return this.prisma.user.findUnique({ where: { id } });
  }

  /** Creates the user and attaches the default role (if the RBAC seed ran). */
  create(email: string, passwordHash: string) {
    return this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({ data: { email, passwordHash } });
      const role = await tx.role.findUnique({
        where: { name: DEFAULT_USER_ROLE },
      });
      if (role) {
        await tx.userRole.create({
          data: { userId: user.id, roleId: role.id },
        });
      }
      return user;
    });
  }

  async update(
    id: string,
    data: UpdateUserFields,
    actorUserId?: string,
  ): Promise<User> {
    // The "not deleting/deleted" test is part of the UPDATE itself: a check
    // made earlier (the controller's) can be overtaken by a deletion that
    // starts in between, and the update would then write ACTIVE/new fields
    // over a tombstone.
    const apply = async (db: Pick<Prisma.TransactionClient, 'user'>) => {
      const { count } = await db.user.updateMany({
        where: {
          id,
          status: { notIn: [UserStatus.DELETING, UserStatus.DELETED] },
        },
        data,
      });
      if (count === 0) {
        const exists = await db.user.findUnique({
          where: { id },
          select: { id: true },
        });
        if (!exists) throw new NotFoundException('User not found');
        throw new ConflictException('User is deleted or being deleted');
      }
      return db.user.findUniqueOrThrow({ where: { id } });
    };

    try {
      // Blocking can remove the last active administrator.
      const user =
        data.status !== undefined && data.status !== UserStatus.ACTIVE
          ? await this.adminInvariant.guarded((tx) => apply(tx))
          : await apply(this.prisma);
      this.logger.log(
        `User ${id} updated by ${actorUserId ?? 'system'}: fields [${Object.keys(data).join(', ')}]`,
      );
      return user;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('Email already registered');
      }
      throw error;
    }
  }

  async initiateEmailChange(
    userId: string,
    newEmail: string,
  ): Promise<{ challengeId: string }> {
    const existing = await this.findByEmail(newEmail);
    if (existing) {
      throw new ConflictException('Email already registered');
    }

    const { challengeId, secret } = await this.challenges.create({
      purpose: ChallengePurpose.EMAIL_CHANGE,
      method: ChallengeMethod.OTP,
      email: newEmail,
      userId,
    });

    try {
      await this.mail.sendMail({
        to: newEmail,
        subject: 'Confirm your new email address',
        text: `Your confirmation code is ${secret}. It expires in 10 minutes.`,
      });
    } catch (error) {
      await this.challenges.discard(challengeId).catch(() => undefined);
      throw error;
    }

    return { challengeId };
  }

  async confirmEmailChange(
    userId: string,
    challengeId: string,
    secret: string,
  ): Promise<User> {
    const challenge = await this.challenges.verify(challengeId, secret);

    if (
      challenge.purpose !== ChallengePurpose.EMAIL_CHANGE ||
      challenge.userId !== userId
    ) {
      throw new BadRequestException('Invalid or expired code');
    }

    return this.update(userId, { email: challenge.email }, userId);
  }

  async initiateSelfDelete(
    userId: string,
    email: string,
  ): Promise<{ challengeId: string }> {
    const { challengeId, secret } = await this.challenges.create({
      purpose: ChallengePurpose.SELF_DELETE,
      method: ChallengeMethod.OTP,
      email,
      userId,
    });

    try {
      await this.mail.sendMail({
        to: email,
        subject: 'Confirm account deletion',
        text: `Your account deletion confirmation code is ${secret}. It expires in 10 minutes. If you did not request this, ignore this email.`,
      });
    } catch (error) {
      await this.challenges.discard(challengeId).catch(() => undefined);
      throw error;
    }

    return { challengeId };
  }

  async confirmSelfDelete(
    userId: string,
    challengeId: string,
    secret: string,
    idempotencyKey?: string,
  ) {
    // Replay of a confirmation that already succeeded (lost response, retry):
    // return the original job instead of failing on the consumed challenge.
    const consumed = await this.challenges.findConsumed(challengeId, secret);
    if (consumed) {
      const jobId = (consumed.metadata as { deletionJobId?: string } | null)
        ?.deletionJobId;
      if (
        consumed.purpose === ChallengePurpose.SELF_DELETE &&
        consumed.userId === userId &&
        jobId
      ) {
        return {
          job: await this.deletion.getStatus(userId, jobId),
          created: false,
          resumed: false,
        };
      }
      throw new BadRequestException('Invalid or expired code');
    }

    const challenge = await this.challenges.check(challengeId, secret);

    if (
      challenge.purpose !== ChallengePurpose.SELF_DELETE ||
      challenge.userId !== userId
    ) {
      throw new BadRequestException('Invalid or expired code');
    }

    // Consume the challenge in the deletion's own transaction: a 409
    // (last administrator, deletion already running) rolls the consumption
    // back instead of burning the code, and the job id is recorded on the
    // challenge so a replay can return it.
    return this.deletion.start(userId, userId, idempotencyKey, (tx, job) =>
      this.challenges.consume(tx, challengeId, { deletionJobId: job.id }),
    );
  }

  toSafeProfile(user: User): SafeProfile {
    return {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      photoUrl: this.photoUrl(user),
      status: user.status,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };
  }

  /** Avatars are served through the API; `v` busts caches when it changes. */
  private photoUrl(user: User): string | null {
    if (!user.photoKey) return null;
    const version = user.updatedAt.getTime();
    return `${this.config.get('APP_BASE_URL')}/users/${user.id}/photo?v=${version}`;
  }

  async list(params: ListUsersParams): Promise<ListUsersResult> {
    const { limit, q, status, sort, order } = params;
    const kind = `${sort}:${order}`;

    let snapshotAt = new Date();
    let after: Prisma.UserWhereInput | undefined;

    if (params.cursor) {
      const cursor = this.cursors.decode<UserCursor>(params.cursor);
      if (cursor.k !== kind || !cursor.v || !cursor.i || !cursor.s) {
        throw new BadRequestException('Invalid cursor');
      }
      snapshotAt = new Date(cursor.s);
      const value = sort === 'createdAt' ? new Date(cursor.v) : cursor.v;
      if (
        Number.isNaN(snapshotAt.getTime()) ||
        (value instanceof Date && Number.isNaN(value.getTime()))
      ) {
        throw new BadRequestException('Invalid cursor');
      }
      const cmp = order === 'asc' ? 'gt' : 'lt';
      after = {
        OR: [
          { [sort]: { [cmp]: value } },
          { [sort]: value, id: { [cmp]: cursor.i } },
        ],
      };
    }

    const where: Prisma.UserWhereInput = {
      createdAt: { lte: snapshotAt },
      ...(status ? { status } : {}),
      ...(q
        ? {
            OR: [
              { email: { contains: q, mode: 'insensitive' } },
              { displayName: { contains: q, mode: 'insensitive' } },
            ],
          }
        : {}),
      ...(after ? { AND: [after] } : {}),
    };

    const users = await this.prisma.user.findMany({
      where,
      orderBy: [{ [sort]: order }, { id: order }],
      take: limit + 1,
    });

    const hasMore = users.length > limit;
    const page = hasMore ? users.slice(0, limit) : users;
    const last = page[page.length - 1];

    return {
      items: page.map((user) => this.toSafeProfile(user)),
      nextCursor:
        hasMore && last
          ? this.cursors.encode({
              v:
                sort === 'createdAt'
                  ? last.createdAt.toISOString()
                  : last.email,
              i: last.id,
              s: snapshotAt.toISOString(),
              k: kind,
            })
          : null,
      snapshotAt: snapshotAt.toISOString(),
    };
  }
}
