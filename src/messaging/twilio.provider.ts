import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Env } from '../config/env';
import { MessagingProvider, PermanentSendError, type OutboundMessage, type SendResult } from './messaging.provider';

const API = 'https://api.twilio.com/2010-04-01';

/**
 * X-Twilio-Signature: base64 HMAC-SHA1, keyed with the auth token, of the full public URL
 * followed by every POST parameter name and value, sorted by name.
 */
export function twilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, key) => acc + key + params[key], url);
  return createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest('base64');
}

export function validTwilioSignature(authToken: string, url: string, params: Record<string, string>, header: string | undefined): boolean {
  if (!header) return false;
  const expected = Buffer.from(twilioSignature(authToken, url, params));
  const given = Buffer.from(header);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** Twilio's terminal error codes for which a retry can't help (invalid number, unsubscribed, unapproved template...). */
const PERMANENT_CODES = new Set([21211, 21408, 21610, 21612, 21614, 63016, 63018, 63024, 63032]);

/** Twilio Programmable Messaging for SMS and WhatsApp (`whatsapp:` addresses, Content templates). */
export class TwilioMessagingProvider extends MessagingProvider {
  readonly name = 'twilio' as const;

  constructor(
    private readonly env: Env,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    super();
  }

  async send(m: OutboundMessage): Promise<SendResult> {
    const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token } = this.env;
    const form = new URLSearchParams();
    if (m.channel === 'WHATSAPP') {
      if (!this.env.TWILIO_WHATSAPP_FROM) throw new PermanentSendError('TWILIO_WHATSAPP_FROM is not set');
      form.set('To', `whatsapp:${m.to}`);
      form.set('From', `whatsapp:${this.env.TWILIO_WHATSAPP_FROM}`);
    } else {
      const from = this.env.TWILIO_SMS_FROM;
      if (!from) throw new PermanentSendError('TWILIO_SMS_FROM is not set');
      form.set('To', m.to);
      form.set(from.startsWith('MG') ? 'MessagingServiceSid' : 'From', from);
    }
    if (m.template) {
      form.set('ContentSid', m.template.contentSid);
      form.set('ContentVariables', JSON.stringify(m.template.variables));
    } else {
      form.set('Body', m.body);
    }
    form.set('StatusCallback', `${this.env.PUBLIC_API_URL}/api/v1/inbound/twilio/status`);

    const res = await this.fetchImpl(`${API}/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: form,
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => ({}))) as { sid?: string; status?: string; code?: number; message?: string };
    if (!res.ok) {
      const error = `Twilio ${res.status}${json.code ? ` (${json.code})` : ''}: ${json.message ?? 'request failed'}`;
      if ((json.code && PERMANENT_CODES.has(json.code)) || res.status === 400 || res.status === 404) throw new PermanentSendError(error);
      throw new Error(error);
    }
    return { providerId: json.sid!, status: json.status === 'failed' || json.status === 'undelivered' ? 'FAILED' : 'QUEUED' };
  }
}
