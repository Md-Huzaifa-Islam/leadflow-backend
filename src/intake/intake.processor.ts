import { Injectable, Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { EventsService } from '../events/events.service';
import { PrismaService } from '../prisma/prisma.service';
import { QUEUES } from '../queues/queue-names';
import { QueueService } from '../queues/queue.service';
import { leadInputSchema, type MappableField } from '../shared';
import type { Processor } from '../worker/processor';
import { DedupService } from './dedup.service';
import { mapPayload } from './field-mapping';

export interface IntakeJob {
  intakeEventId: string;
  correlationId: string;
}

/** Turns a raw intake event into a new lead (or merges a duplicate) and starts the pipeline. */
@Injectable()
export class IntakeProcessor implements Processor<IntakeJob> {
  readonly queue = QUEUES.INTAKE;
  private readonly logger = new Logger('IntakeProcessor');

  constructor(
    private readonly prisma: PrismaService,
    private readonly dedup: DedupService,
    private readonly queues: QueueService,
    private readonly events: EventsService,
  ) {}

  async process(job: Job<IntakeJob>) {
    const { intakeEventId, correlationId } = job.data;
    const event = await this.prisma.intakeEvent.findUnique({ where: { id: intakeEventId }, include: { source: true } });
    if (!event) return { skipped: 'event not found' };
    // Already turned into a lead (e.g. the job was retried after a crash): nothing to do.
    if (event.leadId && event.status !== 'FAILED') return { skipped: 'already processed', leadId: event.leadId };

    const mapped = mapPayload(event.rawPayload as Record<string, unknown>, event.source.fieldMap as Partial<Record<MappableField, string>>);
    const parsed = leadInputSchema.safeParse(mapped);
    if (!parsed.success) {
      const error = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      await this.prisma.intakeEvent.update({ where: { id: event.id }, data: { status: 'FAILED', error, processedAt: new Date() } });
      return { failed: error };
    }

    const result = await this.dedup.upsert(parsed.data, {
      source: event.source.key,
      sourceId: event.sourceId,
      correlationId,
      intakeEventId: event.id,
    });
    await this.prisma.intakeEvent.update({
      where: { id: event.id },
      data: { leadId: result.lead.id, status: result.created ? 'PROCESSED' : 'DUPLICATE', error: null, processedAt: new Date() },
    });
    this.logger.log({ correlationId, leadId: result.lead.id, created: result.created, matchedOn: result.matchedOn }, 'Intake processed');

    if (result.created) {
      await this.queues.add(QUEUES.ENRICH, 'enrich', { leadId: result.lead.id, correlationId, intakeEventId }, { jobId: `enrich-${result.lead.id}` });
      await this.events.publish('lead.created', result.lead.id, { source: event.source.key });
    } else {
      await this.events.publish('lead.updated', result.lead.id, { merged: true });
    }
    return { leadId: result.lead.id, created: result.created };
  }
}
