import { randomUUID } from 'node:crypto';
import { MessagingProvider, PermanentSendError, type OutboundMessage, type SendResult } from './messaging.provider';

/** Numbers in the reserved fictional range +1 555 0100–0199 (any country code) fail, so the failure path is demoable. */
const FAILING = /555010\d$|5550199$/;

/**
 * Stands in for Twilio: every message is "delivered" at once and nothing leaves the
 * server. Replies are played from the lead page ("Simulate reply"), which posts them
 * through the same inbound path a real Twilio webhook uses.
 */
export class MockMessagingProvider extends MessagingProvider {
  readonly name = 'mock' as const;

  async send(m: OutboundMessage): Promise<SendResult> {
    if (FAILING.test(m.to)) throw new PermanentSendError('The number is not reachable (mock: numbers ending 555 01xx fail)');
    return { providerId: `mock-${randomUUID()}`, status: 'DELIVERED' };
  }
}
