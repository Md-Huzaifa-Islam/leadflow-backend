import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import type { Job } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { QUEUES, type PipelineJob } from '../queues/queue-names';
import { QueueService } from '../queues/queue.service';
import type { Processor } from '../worker/processor';
import { AssignmentService } from './assignment.service';

export const SWEEP_BATCH = 100;

/**
 * `route` jobs assign a freshly scored lead. A repeatable `sweep-unassigned` job retries
 * leads in the unassigned queue every minute, so they flow out as soon as a rep comes on
 * shift or frees capacity.
 */
@Injectable()
export class RouteProcessor implements Processor<PipelineJob>, OnApplicationBootstrap {
  readonly queue = QUEUES.ROUTE;
  private readonly logger = new Logger('RouteProcessor');

  constructor(
    private readonly assignments: AssignmentService,
    private readonly prisma: PrismaService,
    private readonly queues: QueueService,
  ) {}

  async onApplicationBootstrap() {
    await this.queues.get(QUEUES.ROUTE).upsertJobScheduler('sweep-unassigned', { every: 60_000 }, { name: 'sweep-unassigned', data: {} });
  }

  async process(job: Job<PipelineJob>) {
    if (job.name === 'sweep-unassigned') return this.sweep();
    const result = await this.assignments.route(job.data.leadId, { correlationId: job.data.correlationId });
    return result;
  }

  async sweep() {
    const leads = await this.prisma.lead.findMany({
      where: { status: 'UNASSIGNED', ownerId: null },
      orderBy: { createdAt: 'asc' },
      take: SWEEP_BATCH,
      select: { id: true, correlationId: true },
    });
    let assigned = 0;
    for (const lead of leads) {
      const result = await this.assignments.route(lead.id, { correlationId: lead.correlationId ?? undefined });
      if (result.status === 'assigned') assigned++;
    }
    if (assigned) this.logger.log({ assigned, checked: leads.length }, 'Assigned leads from the unassigned queue');
    return { checked: leads.length, assigned };
  }
}
