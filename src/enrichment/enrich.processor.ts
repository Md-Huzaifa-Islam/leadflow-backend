import { Injectable, Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { EventsService } from '../events/events.service';
import { PrismaService } from '../prisma/prisma.service';
import { QUEUES, type PipelineJob } from '../queues/queue-names';
import { QueueService } from '../queues/queue.service';
import type { Processor } from '../worker/processor';
import { EnrichmentProvider } from './enrichment.provider';

@Injectable()
export class EnrichProcessor implements Processor<PipelineJob> {
  readonly queue = QUEUES.ENRICH;
  private readonly logger = new Logger('EnrichProcessor');

  constructor(
    private readonly prisma: PrismaService,
    private readonly provider: EnrichmentProvider,
    private readonly queues: QueueService,
    private readonly events: EventsService,
  ) {}

  async process(job: Job<PipelineJob>) {
    const { leadId, correlationId } = job.data;
    const lead = await this.prisma.lead.findUnique({ where: { id: leadId } });
    if (!lead) return { skipped: 'lead not found' };
    if (!lead.enrichedAt) {
      const data = await this.provider.enrich(lead.email);
      // Values the lead supplied themselves win over inferred ones.
      await this.prisma.$transaction([
        this.prisma.lead.update({
          where: { id: lead.id },
          data: {
            companyName: lead.companyName ?? data.companyName,
            domain: lead.domain ?? data.domain,
            industry: lead.industry ?? data.industry,
            sizeBand: lead.sizeBand ?? data.sizeBand,
            country: lead.country ?? data.country,
            websiteTitle: lead.websiteTitle ?? data.websiteTitle,
            enrichedAt: new Date(),
          },
        }),
        this.prisma.activity.create({ data: { leadId: lead.id, type: 'ENRICHED', payload: { provider: this.provider.name, ...data } } }),
      ]);
      this.logger.log({ correlationId, leadId, provider: this.provider.name, industry: data.industry, country: data.country }, 'Lead enriched');
      await this.events.publish('lead.updated', lead.id, { enriched: true });
    }
    await this.queues.add(QUEUES.SCORE, 'score', { leadId, correlationId }, { jobId: `score-${leadId}` });
    return { enriched: true };
  }
}
