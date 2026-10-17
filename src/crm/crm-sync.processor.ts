import { Inject, Injectable, OnApplicationBootstrap } from '@nestjs/common';
import type { Job } from 'bullmq';
import { ENV, type Env } from '../config/env';
import { QUEUES } from '../queues/queue-names';
import { QueueService } from '../queues/queue.service';
import type { Processor } from '../worker/processor';
import { CrmSyncService } from './crm-sync.service';

/** `push` jobs follow lead changes; a repeatable `pull` runs every CRM_PULL_INTERVAL_MINUTES. */
@Injectable()
export class CrmSyncProcessor implements Processor<{ leadId?: string }>, OnApplicationBootstrap {
  readonly queue = QUEUES.CRM_SYNC;
  readonly concurrency = 5;

  constructor(
    private readonly sync: CrmSyncService,
    private readonly queues: QueueService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async onApplicationBootstrap() {
    await this.queues
      .get(QUEUES.CRM_SYNC)
      .upsertJobScheduler('crm-pull', { every: this.env.CRM_PULL_INTERVAL_MINUTES * 60_000 }, { name: 'pull', data: {}, opts: { attempts: 1 } });
  }

  process(job: Job<{ leadId?: string }>) {
    if (job.name === 'pull') return this.sync.pull();
    return this.sync.push(job.data.leadId!);
  }
}
