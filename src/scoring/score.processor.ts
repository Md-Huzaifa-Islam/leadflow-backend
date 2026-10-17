import { Injectable, Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { EventsService } from '../events/events.service';
import { PrismaService } from '../prisma/prisma.service';
import { QUEUES, type PipelineJob } from '../queues/queue-names';
import { QueueService } from '../queues/queue.service';
import type { Processor } from '../worker/processor';
import { ScorerService } from './scorer.service';

@Injectable()
export class ScoreProcessor implements Processor<PipelineJob & { rescore?: boolean }> {
  readonly queue = QUEUES.SCORE;
  private readonly logger = new Logger('ScoreProcessor');

  constructor(
    private readonly prisma: PrismaService,
    private readonly scorer: ScorerService,
    private readonly queues: QueueService,
    private readonly events: EventsService,
  ) {}

  async process(job: Job<PipelineJob & { rescore?: boolean }>) {
    const { leadId, correlationId, rescore } = job.data;
    const lead = await this.prisma.lead.findUnique({ where: { id: leadId } });
    if (!lead) return { skipped: 'lead not found' };
    // Idempotent: a retried job doesn't score twice (rescoring is an explicit request).
    if (lead.scoredAt && !rescore) return { skipped: 'already scored' };

    const outcome = await this.scorer.score(lead, correlationId);
    const { result } = outcome;
    await this.prisma.$transaction([
      this.prisma.lead.update({
        where: { id: lead.id },
        data: { score: result.score, tier: result.tier, scoreReasons: result.reasons, nextAction: result.suggestedNextAction, scoredAt: new Date() },
      }),
      this.prisma.activity.create({
        data: {
          leadId: lead.id,
          type: 'SCORED',
          payload: { score: result.score, tier: result.tier, provider: outcome.provider, attempts: outcome.attempts, fallback: outcome.fallback, rescore: !!rescore },
        },
      }),
    ]);
    this.logger.log({ correlationId, leadId, score: result.score, tier: result.tier, provider: outcome.provider, attempts: outcome.attempts }, 'Lead scored');
    await this.events.publish('lead.updated', lead.id, { score: result.score, tier: result.tier });

    // Only fresh leads continue to routing; a rescore of an owned lead just updates the score.
    if (!lead.ownerId && lead.status === 'NEW') {
      await this.queues.add(QUEUES.ROUTE, 'route', { leadId, correlationId }, { jobId: `route-${leadId}` });
    }
    return { score: result.score, tier: result.tier, provider: outcome.provider };
  }
}
