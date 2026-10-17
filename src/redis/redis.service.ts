import { Inject, Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import IORedis, { type Redis } from 'ioredis';
import { ENV, type Env } from '../config/env';

/**
 * Owns Redis connections. BullMQ requires `maxRetriesPerRequest: null` on its
 * connections; pub/sub needs a dedicated subscriber connection.
 */
@Injectable()
export class RedisService implements OnApplicationShutdown {
  private readonly logger = new Logger(RedisService.name);
  readonly client: Redis;
  private readonly extra: Redis[] = [];

  constructor(@Inject(ENV) private readonly env: Env) {
    this.client = this.create('client');
  }

  /** A new connection (BullMQ workers and subscribers each need their own). */
  create(name: string): Redis {
    const conn = new IORedis(this.env.REDIS_URL, { maxRetriesPerRequest: null, connectionName: `leadflow:${name}` });
    conn.on('error', (err) => this.logger.warn({ err: err.message, name }, 'Redis connection error'));
    if (this.client) this.extra.push(conn);
    return conn;
  }

  /** Channel/key prefix so separate environments (e.g. tests) never collide. */
  key(...parts: string[]) {
    return [this.env.QUEUE_PREFIX, ...parts].join(':');
  }

  /**
   * Runs after every `onModuleDestroy` hook, so workers and queues (which close in
   * `onModuleDestroy`) can drain in-flight jobs over still-open connections first.
   */
  async onApplicationShutdown() {
    await Promise.allSettled([this.client, ...this.extra].map((c) => c.quit()));
  }
}
