import { Injectable } from '@nestjs/common';
import type { Job } from 'bullmq';
import type { LeadEvent } from '../events/events.service';
import { QUEUES } from '../queues/queue-names';
import type { Processor } from '../worker/processor';
import { WebhookDeliveryService } from './webhook-delivery.service';

type WebhookJob = { event: LeadEvent } | { deliveryId: string };

@Injectable()
export class WebhookProcessor implements Processor<WebhookJob> {
  readonly queue = QUEUES.WEBHOOKS;

  constructor(private readonly deliveries: WebhookDeliveryService) {}

  process(job: Job<WebhookJob>) {
    if ('event' in job.data) return this.deliveries.dispatch(job.data.event);
    return this.deliveries.deliver(job.data.deliveryId, job.attemptsMade + 1, job.opts.attempts ?? 1);
  }
}
