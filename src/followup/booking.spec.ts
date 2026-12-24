import { createHmac } from 'node:crypto';
import { twilioSignature, validTwilioSignature } from '../messaging/twilio.provider';
import { freeSlots, validCalSignature } from './booking.service';

const rep = { id: 'r', name: 'Mike', timezone: 'America/New_York', workStart: '09:00', workEnd: '11:00', workDays: [1, 2, 3, 4, 5] };

describe('booking slots', () => {
  it('lists 30-minute slots in the rep’s working hours, skipping weekends, short notice and booked slots', () => {
    // Friday 2027-01-15 09:30 New York (14:30 UTC).
    const now = new Date('2027-01-15T14:30:00Z');
    const slots = freeSlots(rep, [new Date('2027-01-18T14:30:00Z')], now);
    // Friday: 09:00–11:00 with 2 h notice → nothing left. Weekend skipped. Monday 18th: 09:00, (09:30 booked), 10:00, 10:30.
    expect(slots.slice(0, 3).map((s) => s.toISOString())).toEqual(['2027-01-18T14:00:00.000Z', '2027-01-18T15:00:00.000Z', '2027-01-18T15:30:00.000Z']);
    expect(slots.every((s) => ![0, 6].includes(new Date(s.getTime() - 5 * 3600_000).getUTCDay()))).toBe(true);
  });
});

describe('provider signatures', () => {
  it('Twilio: HMAC-SHA1 over the URL and the sorted parameters', () => {
    const params = { To: '+1555', From: '+1444', Body: 'Hi' };
    const expected = createHmac('sha1', 'tok').update('https://x.test/hookBodyHiFrom+1444To+1555').digest('base64');
    expect(twilioSignature('tok', 'https://x.test/hook', params)).toBe(expected);
    expect(validTwilioSignature('tok', 'https://x.test/hook', params, expected)).toBe(true);
    expect(validTwilioSignature('tok', 'https://x.test/other', params, expected)).toBe(false);
    expect(validTwilioSignature('tok', 'https://x.test/hook', { ...params, Body: 'Hj' }, expected)).toBe(false);
    expect(validTwilioSignature('tok', 'https://x.test/hook', params, undefined)).toBe(false);
  });

  it('Cal.com: hex HMAC-SHA256 of the raw body', () => {
    const body = Buffer.from('{"triggerEvent":"BOOKING_CREATED"}');
    const sig = createHmac('sha256', 's3cret').update(body).digest('hex');
    expect(validCalSignature('s3cret', body, sig)).toBe(true);
    expect(validCalSignature('s3cret', body, sig.toUpperCase())).toBe(true);
    expect(validCalSignature('other', body, sig)).toBe(false);
    expect(validCalSignature('s3cret', body, 'no-secret-provided')).toBe(false);
  });
});
