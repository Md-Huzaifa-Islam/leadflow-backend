import { isOptOut, nextSendTime, normalizePhone, renderTemplate, sequenceSchema, validateAiMessage, zonedTimeToUtc } from './followup';

describe('follow-up helpers', () => {
  it('normalises phone numbers to E.164', () => {
    expect(normalizePhone('+1 (415) 555-0142')).toBe('+14155550142');
    expect(normalizePhone('0044 20 7946 0958')).toBe('+442079460958');
    expect(normalizePhone('030 1234567', 'DE')).toBe('+49301234567');
    expect(normalizePhone('01712 345678', 'bd')).toBe('+8801712345678');
    expect(normalizePhone('555-0142')).toBeNull(); // no country, no +
    expect(normalizePhone('call me', 'US')).toBeNull();
    expect(normalizePhone('+12')).toBeNull();
    expect(normalizePhone('+1 415 555 0142 ext. 12')).toBe('+14155550142');
  });

  it('finds the next time inside the send window in the lead’s time zone', () => {
    const tz = 'Europe/Berlin';
    // 10:00 Berlin (winter, UTC+1): inside 09:00–20:00 → now.
    const inside = new Date('2027-01-12T09:00:00Z');
    expect(nextSendTime(inside, tz, '09:00', '20:00')).toEqual(inside);
    // 06:00 Berlin → 09:00 the same day.
    expect(nextSendTime(new Date('2027-01-12T05:00:00Z'), tz, '09:00', '20:00')).toEqual(new Date('2027-01-12T08:00:00Z'));
    // 21:30 Berlin → 09:00 the next day.
    expect(nextSendTime(new Date('2027-01-12T20:30:00Z'), tz, '09:00', '20:00')).toEqual(new Date('2027-01-13T08:00:00Z'));
    // Across the DST change (Berlin goes to UTC+2 on 2027-03-28).
    expect(nextSendTime(new Date('2027-03-27T21:00:00Z'), tz, '09:00', '20:00')).toEqual(new Date('2027-03-28T07:00:00Z'));
    expect(zonedTimeToUtc(2027, 7, 1, 9, 0, 'America/New_York')).toEqual(new Date('2027-07-01T13:00:00Z'));
  });

  it('checks AI-written messages against the rules', () => {
    const link = 'https://app.example.com/book/abc';
    expect(validateAiMessage(`Hi Sam, Mike here. Book a time: ${link}`, link)).toEqual([]);
    expect(validateAiMessage(`Hi Sam, book: ${link}.`, link)).toEqual([]);
    expect(validateAiMessage('Hi Sam, reply to book', link)).toContain('The message must contain the booking link exactly once');
    expect(validateAiMessage(`Hi ${link} ${link}`, link)).toContain('The message must contain the booking link exactly once');
    expect(validateAiMessage(`Hi, see https://evil.example ${link}`, link)).toContain('The message must not contain other links');
    expect(validateAiMessage(`Plans from $49 ${link}`, link)).toContain('The message must not mention prices, discounts or guarantees');
    expect(validateAiMessage(`Hi {firstName} ${link}`, link)).toContain('The message contains an unfilled placeholder');
    expect(validateAiMessage(`${'x'.repeat(320)} ${link}`, link)[0]).toMatch(/limit is 320/);
  });

  it('recognises opt-out replies only when that is the whole message', () => {
    for (const w of ['STOP', 'stop.', ' Unsubscribe ', 'opt out', 'STOPP', 'abmelden']) expect(isOptOut(w)).toBe(true);
    for (const w of ['Please don’t stop the demo', 'stop by tomorrow?', 'ok']) expect(isOptOut(w)).toBe(false);
  });

  it('renders templates and validates sequences', () => {
    expect(renderTemplate('Hi {firstName}, {repName} here: {bookingLink} {unknown}', { firstName: 'Sam', repName: 'Mike', company: 'Acme', bookingLink: 'L' })).toBe('Hi Sam, Mike here: L {unknown}');
    const base = { name: 'S', channel: 'SMS', tiers: ['HOT'], enabled: true };
    expect(sequenceSchema.safeParse({ ...base, steps: [{ delayMinutes: 0, mode: 'template', text: 'Hi {firstName} {bookingLink}' }] }).success).toBe(true);
    expect(sequenceSchema.safeParse({ ...base, steps: [{ delayMinutes: 0, mode: 'template', text: 'Hi {firstName}' }] }).success).toBe(false);
    expect(sequenceSchema.safeParse({ ...base, steps: [{ delayMinutes: 0, mode: 'ai', text: 'Hi {nme} {bookingLink}' }] }).success).toBe(false);
    expect(sequenceSchema.safeParse({ ...base, steps: [{ delayMinutes: 0, mode: 'ai', text: 'x {bookingLink}', whatsappContentSid: 'nope' }] }).success).toBe(false);
  });
});
