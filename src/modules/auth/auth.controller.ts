import {
  Body,
  Controller,
  Get,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { ConfigService } from '@/core/config/config.service';
import { JwtAuthGuard } from '@/core/auth/jwt-auth.guard';
import type { AuthenticatedRequest } from '@/core/auth/jwt-auth.guard';
import {
  challengeSecretOf,
  confirmChallengeBodySchema,
} from '@/core/challenge/dto/confirm-challenge.dto';
import type { ConfirmChallengeBodyDto } from '@/core/challenge/dto/confirm-challenge.dto';
import { sendConfirmPage } from '@/core/http/confirm-page';
import { SENSITIVE_THROTTLE } from '@/core/throttler/sensitive-throttle';
import { ZodValidationPipe } from '@/core/validation/zod-validation.pipe';

import { AuthService } from './auth.service';
import type { AuthTokens } from './auth.service';
import { loginSchema } from './dto/login.dto';
import type { LoginDto } from './dto/login.dto';
import { registerSchema } from './dto/register.dto';
import type { RegisterDto } from './dto/register.dto';

const ACCESS_TOKEN_MAX_AGE = 15 * 60;
// Refresh token is only sent to the endpoints that need it.
const REFRESH_COOKIE_PATH = '/auth/refresh';
const REFRESH_TOKEN_MAX_AGE = 30 * 24 * 60 * 60;

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly config: ConfigService,
  ) {}

  @Post('register')
  @Throttle(SENSITIVE_THROTTLE)
  async register(
    @Body(new ZodValidationPipe(registerSchema)) dto: RegisterDto,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    const result = await this.authService.register(dto);

    if (result.requiresConfirmation) {
      return { requiresConfirmation: true, challengeId: result.challengeId };
    }

    this.setAuthCookies(res, result.tokens);

    return { id: result.user.id, email: result.user.email };
  }

  @Post('register/confirm')
  @Throttle(SENSITIVE_THROTTLE)
  async confirmRegistrationOtp(
    @Body(new ZodValidationPipe(confirmChallengeBodySchema))
    dto: ConfirmChallengeBodyDto,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    const { user, tokens } = await this.authService.confirmRegistration(
      dto.challengeId,
      challengeSecretOf(dto),
    );
    this.setAuthCookies(res, tokens);

    return { id: user.id, email: user.email };
  }

  /** Inert interstitial: the link itself never changes state (see sendConfirmPage). */
  @Get('register/confirm')
  @Throttle(SENSITIVE_THROTTLE)
  confirmRegistrationPage(@Res({ passthrough: true }) res: FastifyReply) {
    return sendConfirmPage(res, 'Confirm registration');
  }

  @Post('login')
  @Throttle(SENSITIVE_THROTTLE)
  async login(
    @Body(new ZodValidationPipe(loginSchema)) dto: LoginDto,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    const result = await this.authService.login(dto);

    if (result.requiresConfirmation) {
      return { requiresConfirmation: true, challengeId: result.challengeId };
    }

    this.setAuthCookies(res, result.tokens);

    return { id: result.user.id, email: result.user.email };
  }

  @Post('login/confirm')
  @Throttle(SENSITIVE_THROTTLE)
  async confirmLoginOtp(
    @Body(new ZodValidationPipe(confirmChallengeBodySchema))
    dto: ConfirmChallengeBodyDto,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    const { user, tokens } = await this.authService.confirmLogin(
      dto.challengeId,
      challengeSecretOf(dto),
    );
    this.setAuthCookies(res, tokens);

    return { id: user.id, email: user.email };
  }

  /** Inert interstitial: the link itself never changes state (see sendConfirmPage). */
  @Get('login/confirm')
  @Throttle(SENSITIVE_THROTTLE)
  confirmLoginPage(@Res({ passthrough: true }) res: FastifyReply) {
    return sendConfirmPage(res, 'Confirm login');
  }

  @Post('refresh')
  async refresh(
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    const tokens = await this.authService.refresh(req.cookies['refresh_token']);
    this.setAuthCookies(res, tokens);

    return { success: true };
  }

  @Post('logout')
  logout(@Res({ passthrough: true }) res: FastifyReply) {
    res.clearCookie('access_token', { path: '/' });
    res.clearCookie('refresh_token', { path: REFRESH_COOKIE_PATH });
    // Clear the legacy site-wide refresh cookie issued before the path was narrowed.
    res.clearCookie('refresh_token', { path: '/' });

    return { success: true };
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  me(@Req() req: AuthenticatedRequest) {
    return req.user;
  }

  private setAuthCookies(res: FastifyReply, tokens: AuthTokens) {
    const secure = this.config.get('NODE_ENV') === 'production';

    res.setCookie('access_token', tokens.accessToken, {
      httpOnly: true,
      secure,
      sameSite: 'lax',
      path: '/',
      maxAge: ACCESS_TOKEN_MAX_AGE,
    });

    res.setCookie('refresh_token', tokens.refreshToken, {
      httpOnly: true,
      secure,
      sameSite: 'lax',
      path: REFRESH_COOKIE_PATH,
      maxAge: REFRESH_TOKEN_MAX_AGE,
    });
  }
}
