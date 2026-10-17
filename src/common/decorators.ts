import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import { AppException } from './app-exception';
import type { AppRequest, AuthUser, UserRole } from './request-context';

export const IS_PUBLIC = 'isPublic';
export const ROLES = 'roles';

/** Skip authentication for a route or controller. */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/** Restrict a route to the given roles (checked by the global auth guard). */
export const Roles = (...roles: UserRole[]) => SetMetadata(ROLES, roles);

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser => {
  const user = ctx.switchToHttp().getRequest<AppRequest>().user;
  if (!user) throw AppException.unauthenticated();
  return user;
});

export const ClientIp = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): string => ctx.switchToHttp().getRequest<AppRequest>().ip ?? 'unknown',
);
