import type { Request } from 'express';

export type UserRole = 'ADMIN' | 'MANAGER' | 'REP';

export interface AuthUser {
  id: string;
  email: string;
  role: UserRole;
}

export interface AppRequest extends Request {
  user?: AuthUser;
  correlationId?: string;
}
