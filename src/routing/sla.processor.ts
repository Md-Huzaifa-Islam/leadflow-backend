import { Injectable, Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { EventsService } from '../events/events.service';
import { PrismaService } from '../prisma/prisma.service';
import { QUEUES } from '../queues/queue-names';
import type { Processor } from '../worker/processor';
import { AssignmentService } from './assignment.service';

export interface SlaJob {
  leadId: string;
  assignmentId: string;
  correlationId?: string;
}

/**
 * Fires `SLA_HOT_MINUTES` after a HOT lead is assigned. If that assignment is still the
 * active one and nobody has contacted the lead, it records the breach, notifies managers
 * (live event) and reassigns the lead to another eligible rep.
 */
@Injectable()
export class SlaProcessor implements Processor<SlaJob> {
  readonly queue = QUEUES.SLA;
  private readonly logger = new Logger('SlaProcessor');

  constructor(
    private readonly prisma: PrismaService,
    private readonly assignments: AssignmentService,
    private readonly events: EventsService,
  ) {}

  process(job: Job<SlaJob>) {
    return this.check(job.data);
  }

  async check({ leadId, assignmentId, correlationId }: SlaJob, now = new Date()) {
    const [lead, assignment] = await Promise.all([
      this.prisma.lead.findUnique({ where: { id: leadId } }),
      this.prisma.assignment.findUnique({ where: { id: assignmentId }, include: { user: { select: { name: true } } } }),
    ]);
    if (!lead || !assignment) return { status: 'skipped', reason: 'not found' };
    if (!assignment.active || lead.ownerId !== assignment.userId) return { status: 'skipped', reason: 'lead was reassigned' };
    if (lead.firstContactedAt || lead.status !== 'ASSIGNED') return { status: 'met' };

    const minutes = await this.assignments.slaMinutes();
    const overdueMs = now.getTime() - assignment.createdAt.getTime();
    if (overdueMs < minutes * 60_000) return { status: 'not_due' };

    await this.prisma.activity.create({
      data: { leadId, type: 'SLA_BREACHED', payload: { minutes, ownerId: assignment.userId, ownerName: assignment.user.name } },
    });
    await this.events.publish('lead.sla_breached', leadId, { minutes, ownerName: assignment.user.name });
    const result = await this.assignments.route(leadId, {
      mode: 'reassign',
      correlationId,
      reasonPrefix: `SLA breach: ${assignment.user.name} did not contact this HOT lead within ${minutes} min`,
      now,
    });
    this.logger.warn({ correlationId, leadId, from: assignment.userId, result: result.status }, 'HOT lead SLA breached');
    return { status: 'breached', reassignment: result };
  }
}
