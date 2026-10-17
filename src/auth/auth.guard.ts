import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { AppException } from '../common/app-exception';
import { IS_PUBLIC, ROLES } from '../common/decorators';
import type { AppRequest, UserRole } from '../common/request-context';
import type { SessionPayload } from './auth.service';

export const SESSION_COOKIE = 'lf_session';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Global guard. Accepts the httpOnly session cookie (web app) or a Bearer token (API
 * clients). Cookie-authenticated writes must send `X-Requested-With`, which a cross-site
 * form can't set, so the cookie can't be abused for CSRF.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
  ) {}

  canActivate(ctx: ExecutionContext): boolean {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const req = ctx.switchToHttp().getRequest<AppRequest>();
    const header = req.headers.authorization;
    const bearer = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    const cookie = req.cookies?.[SESSION_COOKIE] as string | undefined;
    const token = bearer ?? cookie;
    if (!token) throw AppException.unauthenticated();
    if (!bearer && !SAFE_METHODS.has(req.method) && !req.headers['x-requested-with']) {
      throw AppException.forbidden('Missing X-Requested-With header');
    }
    let payload: SessionPayload;
    try {
      payload = this.jwt.verify<SessionPayload>(token);
    } catch {
      throw AppException.unauthenticated('Session expired, please sign in again');
    }
    req.user = { id: payload.sub, email: payload.email, role: payload.role };

    const roles = this.reflector.getAllAndOverride<UserRole[] | undefined>(ROLES, targets);
    if (roles && !roles.includes(payload.role)) throw AppException.forbidden('Your role cannot perform this action');
    return true;
  }
}
