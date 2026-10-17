import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AppException } from '../common/app-exception';
import { PrismaService } from '../prisma/prisma.service';
import { hashPassword, verifyPassword } from './password';

export interface SessionPayload {
  sub: string;
  email: string;
  role: 'ADMIN' | 'MANAGER' | 'REP';
}

@Injectable()
export class AuthService {
  private dummy?: Promise<string>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
  ) {}

  async login(email: string, password: string) {
    const user = await this.prisma.user.findUnique({ where: { email: email.trim().toLowerCase() } });
    // Compare against a dummy hash for unknown emails so timing doesn't reveal accounts.
    this.dummy ??= hashPassword('not-a-real-password-0');
    const ok = user ? await verifyPassword(user.passwordHash, password) : await verifyPassword(await this.dummy, password).then(() => false);
    if (!user || !ok) throw AppException.unauthenticated('Invalid email or password');
    if (!user.active) throw AppException.forbidden('This account is deactivated');
    const token = this.jwt.sign({ sub: user.id, email: user.email, role: user.role } satisfies SessionPayload);
    return { token, user: { id: user.id, email: user.email, name: user.name, role: user.role } };
  }
}
