import type { Channel } from '../shared';

export interface OutboundMessage {
  channel: Channel;
  /** E.164 phone number. */
  to: string;
  /** Text to send, or the rendered text of the template (stored for display either way). */
  body: string;
  /** WhatsApp only: approved Content template, used outside the 24-hour customer window. */
  template?: { contentSid: string; variables: Record<string, string> };
}

export interface SendResult {
  providerId: string;
  status: 'QUEUED' | 'SENT' | 'DELIVERED' | 'FAILED';
  error?: string;
}

/** Error from the provider that a retry won't fix (bad number, unapproved template, opted out at carrier). */
export class PermanentSendError extends Error {}

/** Sends SMS and WhatsApp messages. Inbound messages and status callbacks arrive on webhooks. */
export abstract class MessagingProvider {
  abstract readonly name: 'mock' | 'twilio';
  abstract send(message: OutboundMessage): Promise<SendResult>;
}
