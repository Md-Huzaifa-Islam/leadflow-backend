import { Inject, Injectable, Logger } from '@nestjs/common';
import { ENV, type Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { QUEUES } from '../queues/queue-names';
import { QueueService } from '../queues/queue.service';
import { RedisService } from '../redis/redis.service';
import { WEBHOOK_EVENTS, type WebhookEvent } from '../shared';

/** Domain events pushed to browsers over SSE and fanned out to outbound webhooks and CRM sync. */
export type LeadEventType =
  | 'lead.created'
  | 'lead.updated'
  | 'lead.assigned'
  | 'lead.unassigned'
  | 'lead.status_changed'
  | 'lead.sla_breached'
  | 'lead.replied'
  | 'lead.meeting_booked'
  | 'lead.opted_out';

export interface LeadEvent {
  type: LeadEventType;
  leadId: string;
  at: string;
  data?: Record<string, unknown>;
}

/** Changes worth a CRM push (initial enrichment/scoring is followed by assignment anyway). */
function shouldPushToCrm(e: LeadEvent) {
  if (e.data?.via === 'crm') return false; // came from the CRM; don't echo it back
  if (e.type === 'lead.assigned' || e.type === 'lead.unassigned' || e.type === 'lead.status_changed') return true;
  return e.type === 'lead.updated' && (!!e.data?.fields || !!e.data?.rescore);
}

const PUSH_DELAY_MS = 500;
const SUBSCRIPTION_CACHE_MS = 5_000;

/**
 * Publishes events on a Redis channel. Workers and API replicas all publish; every API
 * replica subscribes and forwards to its connected SSE clients. Webhook-worthy events
 * become `webhooks` dispatch jobs and lead changes become (debounced) CRM push jobs.
 */
@Injectable()
export class EventsService {
  private readonly logger = new Logger(EventsService.name);
  private subscribed?: { events: Set<string>; until: number };

  constructor(
    private readonly redis: RedisService,
    private readonly queues: QueueService,
    private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  get channel() {
    return this.redis.key('events');
  }

  async publish(type: LeadEventType, leadId: string, data?: Record<string, unknown>) {
    const event: LeadEvent = { type, leadId, at: new Date().toISOString(), data };
    try {
      await this.redis.client.publish(this.channel, JSON.stringify(event));
    } catch (err) {
      // Live updates are best effort; never fail the pipeline because of them.
      this.logger.warn({ err: (err as Error).message, type, leadId }, 'Failed to publish event');
    }
    await this.fanOut(event);
  }

  /** Forget the cached webhook subscriptions (after endpoints change). */
  invalidateSubscriptions() {
    this.subscribed = undefined;
  }

  private async fanOut(event: LeadEvent) {
    try {
      if ((WEBHOOK_EVENTS as readonly string[]).includes(event.type) && (await this.hasSubscribers(event.type as WebhookEvent))) {
        await this.queues.add(QUEUES.WEBHOOKS, 'dispatch', { event });
      }
      if (this.env.CRM_SYNC_ENABLED && shouldPushToCrm(event)) {
        // The job pushes the lead's latest state and skips itself if that state was already
        // pushed, so a burst of changes costs one CRM write, and no change is ever dropped.
        await this.queues.add(QUEUES.CRM_SYNC, 'push', { leadId: event.leadId }, { delay: PUSH_DELAY_MS });
      }
    } catch (err) {
      this.logger.error({ err: (err as Error).message, type: event.type, leadId: event.leadId }, 'Failed to enqueue integrations for event');
    }
  }

  private async hasSubscribers(type: WebhookEvent) {
    if (!this.subscribed || this.subscribed.until < Date.now()) {
      const rows = await this.prisma.webhookEndpoint.findMany({ where: { active: true }, select: { events: true } });
      this.subscribed = { events: new Set(rows.flatMap((r) => r.events)), until: Date.now() + SUBSCRIPTION_CACHE_MS };
    }
    return this.subscribed.events.has(type);
  }
}
