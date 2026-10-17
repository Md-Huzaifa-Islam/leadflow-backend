import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../redis/redis.service';

/** Domain events pushed to browsers over SSE (and fanned out to outbound webhooks). */
export type LeadEventType =
  | 'lead.created'
  | 'lead.updated'
  | 'lead.assigned'
  | 'lead.unassigned'
  | 'lead.status_changed'
  | 'lead.sla_breached';

export interface LeadEvent {
  type: LeadEventType;
  leadId: string;
  at: string;
  data?: Record<string, unknown>;
}

/**
 * Publishes events on a Redis channel. Workers and API replicas all publish; every API
 * replica subscribes and forwards to its connected SSE clients.
 */
@Injectable()
export class EventsService {
  private readonly logger = new Logger(EventsService.name);

  constructor(private readonly redis: RedisService) {}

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
  }
}
