/* Docker healthcheck for worker containers: is there a fresh heartbeat from this host? */
import IORedis from 'ioredis';
import { hostname } from 'node:os';

async function main() {
  const redis = new IORedis(process.env.REDIS_URL ?? 'redis://localhost:6379', { lazyConnect: true, maxRetriesPerRequest: 1 });
  await redis.connect();
  const keys = await redis.keys(`${process.env.QUEUE_PREFIX ?? 'leadflow'}:worker:${hostname()}:*`);
  await redis.quit();
  process.exit(keys.length > 0 ? 0 : 1);
}

main().catch(() => process.exit(1));
