import { execSync } from 'node:child_process';
import IORedis from 'ioredis';
import { Client } from 'pg';

/** Creates the test database if needed, applies migrations and clears the test Redis db. */
export default async function globalSetup() {
  require('./setup-env');
  const url = new URL(process.env.DATABASE_URL!);
  const dbName = url.pathname.slice(1);
  const server = new URL(url.toString());
  server.pathname = '/postgres';
  const client = new Client({ connectionString: server.toString() });
  await client.connect();
  try {
    const db = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (db.rowCount === 0) await client.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await client.end();
  }
  execSync('pnpm exec prisma migrate deploy', { stdio: 'inherit', env: process.env });

  const redis = new IORedis(process.env.REDIS_URL!);
  await redis.flushdb();
  await redis.quit();
}
