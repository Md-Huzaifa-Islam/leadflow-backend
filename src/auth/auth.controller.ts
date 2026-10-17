import { Body, Controller, Get, HttpCode, Inject, Post, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { AppException } from '../common/app-exception';
import { CurrentUser, Public } from '../common/decorators';
import type { AuthUser } from '../common/request-context';
import { ENV, env, type Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { SESSION_COOKIE } from './auth.guard';
import { AuthService } from './auth.service';

class LoginDto extends createZodDto(z.object({ email: z.string().trim().email(), password: z.string().min(1).max(128) })) {}

@ApiTags('auth')
@Controller()
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Public()
  @Throttle({ default: { limit: env().LOGIN_RATE_LIMIT_PER_MINUTE, ttl: 60_000 } })
  @Post('auth/login')
  @HttpCode(200)
  async login(@Body() body: LoginDto, @Res({ passthrough: true }) res: Response) {
    const { token, user } = await this.auth.login(body.email, body.password);
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: this.env.COOKIE_SECURE,
      path: '/',
      maxAge: this.env.JWT_TTL_SECONDS * 1000,
    });
    return { user, token };
  }

  @Public()
  @Post('auth/logout')
  @HttpCode(204)
  logout(@Res({ passthrough: true }) res: Response) {
    res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: 'lax', secure: this.env.COOKIE_SECURE, path: '/' });
  }

  @Get('me')
  async me(@CurrentUser() auth: AuthUser) {
    const user = await this.prisma.user.findUnique({
      where: { id: auth.id },
      select: { id: true, email: true, name: true, role: true, active: true, timezone: true, maxOpenLeads: true, openLeadCount: true },
    });
    if (!user?.active) throw AppException.unauthenticated();
    return user;
  }
}
