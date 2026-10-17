import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { Worker } from 'bullmq';
import { hostname } from 'node:os';
import { ENV, type Env } from '../config/env';
import { RedisService } from '../redis/redis.service';
import { PROCESSORS, type Processor } from './processor';

export const HEARTBEAT_TTL_SECONDS = 30;

/** Runs one BullMQ Worker per registered processor and publishes a liveness heartbeat. */
@Injectable()
export class WorkerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('Worker');
  private readonly workers: Worker[] = [];
  private heartbeat?: NodeJS.Timeout;
  readonly id = `${hostname()}:${process.pid}`;

  constructor(
    private readonly redis: RedisService,
    @Inject(ENV) private readonly env: Env,
    @Optional() @Inject(PROCESSORS) private readonly processors: Processor[] = [],
  ) {}

  onApplicationBootstrap() {
    for (const p of this.processors) {
      const worker = new Worker(p.queue, (job) => p.process(job), {
        connection: this.redis.create(`worker:${p.queue}`),
        prefix: this.redis.key('bull'),
        concurrency: p.concurrency ?? this.env.WORKER_CONCURRENCY,
      });
      worker.on('failed', (job, err) =>
        this.logger.warn({ queue: p.queue, jobId: job?.id, attempt: job?.attemptsMade, err: err.message, correlationId: job?.data?.correlationId }, 'Job failed'),
      );
      worker.on('error', (err) => this.logger.error({ queue: p.queue, err: err.message }, 'Worker error'));
      this.workers.push(worker);
    }
    const beat = () =>
      this.redis.client.set(this.redis.key('worker', this.id), new Date().toISOString(), 'EX', HEARTBEAT_TTL_SECONDS).catch(() => undefined);
    void beat();
    this.heartbeat = setInterval(beat, 10_000);
    this.logger.log({ queues: this.processors.map((p) => p.queue), workerId: this.id }, 'Worker started');
  }

  /**
   * Shutdown order matters: workers drain here (`onModuleDestroy`), before Redis and
   * Prisma close their connections in `onApplicationShutdown`. close() waits for
   * in-flight jobs, so a rolling restart doesn't abandon work.
   */
  async onModuleDestroy() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    await Promise.allSettled(this.workers.map((w) => w.close()));
    await this.redis.client.del(this.redis.key('worker', this.id)).catch(() => undefined);
  }
}
