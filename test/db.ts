import { PrismaClient, type Role } from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';
import { hashPassword } from '../src/auth/password';

export const db = new PrismaClient();
export const PASSWORD = 'Passw0rd!';
let hash: Promise<string> | undefined;

export async function resetDb() {
  const tables = await db.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await db.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
}

export async function createSources() {
  await db.intakeSource.createMany({
    data: [
      { key: 'website', type: 'FORM', name: 'Website' },
      { key: 'other-form', type: 'FORM', name: 'Other form' },
      { key: 'partner', type: 'WEBHOOK', name: 'Partner', fieldMap: { email: 'contact.email', firstName: 'contact.first', lastName: 'contact.last', companyName: 'company.name', title: 'contact.roles.0' } },
      { key: 'csv-import', type: 'CSV', name: 'CSV' },
    ],
  });
}

let n = 0;
export async function createUser(server: App, role: Role, extra: Record<string, unknown> = {}) {
  hash ??= hashPassword(PASSWORD);
  n++;
  const email = `${role.toLowerCase()}${n}-${Date.now()}@test.dev`;
  const user = await db.user.create({ data: { email, name: `${role} ${n}`, role, passwordHash: await hash, ...extra } });
  const res = await request(server).post('/api/v1/auth/login').send({ email, password: PASSWORD }).expect(200);
  return { user, token: res.body.token as string };
}
