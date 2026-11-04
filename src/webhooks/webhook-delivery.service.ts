import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { ENV, type Env } from '../config/env';
import { isPublicAddress } from '../enrichment/safe-fetch';
import type { LeadEvent } from '../events/events.service';
import { PrismaService } from '../prisma/prisma.service';
import { QUEUES } from '../queues/queue-names';
import { QueueService } from '../queues/queue.service';
import { signWebhook } from '../shared';

export const TIMEOUT_MS = 10_000;

const LEAD_FIELDS = {
  id: true, email: true, firstName: true, lastName: true, phone: true, title: true, companyName: true, domain: true, industry: true,
  sizeBand: true, country: true, source: true, status: true, stage: true, score: true, tier: true, scoreReasons: true, nextAction: true,
  createdAt: true, assignedAt: true, owner: { select: { id: true, name: true, email: true } },
} satisfies Prisma.LeadSelect;

/**
 * Outbound webhooks. `dispatch` turns one event into a delivery row per subscribed endpoint;
 * each delivery is its own job with exponential backoff, so one slow endpoint never holds
 * up the others. Requests are signed (see `signWebhook`).
 */
@Injectable()
export class WebhookDeliveryService {
  private readonly logger = new Logger(WebhookDeliveryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queues: QueueService,
    @Inject(ENV) private readonly env: Env,
    private readonly http: typeof fetch = fetch,
  ) {}

  async dispatch(event: LeadEvent) {
    const endpoints = await this.prisma.webhookEndpoint.findMany({ where: { active: true, events: { has: event.type } } });
    if (!endpoints.length) return { deliveries: 0 };
    const lead = await this.prisma.lead.findUnique({ where: { id: event.leadId }, select: LEAD_FIELDS });
    const ids: string[] = [];
    for (const endpoint of endpoints) {
      const id = randomUUID();
      const payload = { id, event: event.type, occurredAt: event.at, data: { lead, ...event.data } };
      await this.prisma.webhookDelivery.create({ data: { id, endpointId: endpoint.id, event: event.type, payload: payload as Prisma.InputJsonValue } });
      await this.enqueue(id);
      ids.push(id);
    }
    return { deliveries: ids.length };
  }

  /** A signed `webhook.test` delivery, so admins can check an endpoint from the UI. */
  async sendTest(endpointId: string) {
    const id = randomUUID();
    const payload = { id, event: 'webhook.test', occurredAt: new Date().toISOString(), data: { message: 'Hello from LeadFlow' } };
    const delivery = await this.prisma.webhookDelivery.create({ data: { id, endpointId, event: 'webhook.test', payload } });
    await this.enqueue(id);
    return delivery;
  }

  async redeliver(deliveryId: string) {
    await this.prisma.webhookDelivery.update({ where: { id: deliveryId }, data: { status: 'PENDING', attempts: 0, lastError: null } });
    await this.enqueue(deliveryId, `${deliveryId}-${Date.now()}`);
  }

  enqueue(deliveryId: string, jobId = deliveryId) {
    return this.queues.add(
      QUEUES.WEBHOOKS,
      'deliver',
      { deliveryId },
      { jobId: `delivery-${jobId}`, attempts: this.env.WEBHOOK_MAX_ATTEMPTS, backoff: { type: 'exponential', delay: this.env.WEBHOOK_BACKOFF_MS } },
    );
  }

  /** One attempt. Throws on failure so BullMQ retries with backoff; the last failure marks the delivery FAILED. */
  async deliver(deliveryId: string, attempt: number, maxAttempts: number) {
    const delivery = await this.prisma.webhookDelivery.findUnique({ where: { id: deliveryId }, include: { endpoint: true } });
    if (!delivery) return { skipped: 'delivery not found' };
    if (delivery.status === 'SUCCESS') return { skipped: 'already delivered' };
    if (!delivery.endpoint.active) {
      await this.prisma.webhookDelivery.update({ where: { id: deliveryId }, data: { status: 'FAILED', lastError: 'Endpoint is disabled' } });
      return { skipped: 'endpoint disabled' };
    }

    // Endpoint URLs are admin input: refuse private/loopback targets (other containers,
    // the Docker host) so a webhook cannot be used to probe the internal network.
    if (!this.env.WEBHOOK_ALLOW_PRIVATE_URLS && !(await resolvesToPublic(delivery.endpoint.url))) {
      await this.prisma.webhookDelivery.update({
        where: { id: deliveryId },
        data: { attempts: { increment: 1 }, status: 'FAILED', lastError: 'Endpoint must resolve to a public address' },
      });
      return { skipped: 'private address' };
    }

    const body = JSON.stringify(delivery.payload);
    const { header } = signWebhook(delivery.endpoint.secret, body);
    let status: number | null = null;
    let error: string | null = null;
    try {
      const res = await this.http(delivery.endpoint.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'LeadFlow-Webhooks/1.0',
          'x-leadflow-event': delivery.event,
          'x-leadflow-delivery': delivery.id,
          'x-leadflow-signature': header,
        },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      status = res.status;
      if (res.status < 200 || res.status >= 300) error = `HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`;
    } catch (err) {
      error = (err as Error).name === 'TimeoutError' ? `Timed out after ${TIMEOUT_MS / 1000} s` : (err as Error).message;
    }

    const final = attempt >= maxAttempts;
    await this.prisma.webhookDelivery.update({
      where: { id: deliveryId },
      data: {
        attempts: { increment: 1 },
        responseStatus: status,
        lastError: error,
        status: error ? (final ? 'FAILED' : 'PENDING') : 'SUCCESS',
        deliveredAt: error ? null : new Date(),
      },
    });
    if (error) {
      this.logger.warn({ deliveryId, endpointId: delivery.endpointId, attempt, final, error }, 'Webhook delivery failed');
      throw new Error(error);
    }
    return { status };
  }
}

/** True when every address the URL's host resolves to is public. */
export async function resolvesToPublic(url: string): Promise<boolean> {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  const addresses = await lookup(host, { all: true }).catch(() => []);
  return addresses.length > 0 && addresses.every((a) => isPublicAddress(a.address));
}
