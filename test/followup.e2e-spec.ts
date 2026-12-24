import { createHmac, randomUUID } from 'node:crypto';
import type { Lead, Prisma, Tier, User } from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';
import { FollowupService } from '../src/followup/followup.service';
import { MockLlmProvider } from '../src/llm/mock-llm.provider';
import { twilioSignature } from '../src/messaging/twilio.provider';
import { createSources, createUser, db, resetDb } from './db';
import { closeApp, getApp } from './helpers';
import { startWorker, stopWorker, waitFor } from './worker';

const ALWAYS = { timezone: 'UTC', workStart: '00:00', workEnd: '23:30', workDays: [1, 2, 3, 4, 5, 6, 7] };
const ANYTIME = { enabled: true, sendFrom: '00:00', sendUntil: '23:59', autoReplyBooking: true, companyName: 'Acme' };
const auth = (t: string) => ({ authorization: `Bearer ${t}` });

/** An email whose mock-LLM fault bucket is `fault` (drives the AI repair / fallback paths). */
function emailWithFault(fault: 'none' | 'repairable' | 'persistent') {
  for (let i = 0; ; i++) {
    const email = `buyer${i}-${randomUUID().slice(0, 6)}@cloudnest.io`;
    if (MockLlmProvider.faultFor(email) === fault) return email;
  }
}

describe('follow-up: SMS / WhatsApp sequences, replies, opt-out, booking', () => {
  let server: App;
  let followup: FollowupService;
  let admin: { user: User; token: string };
  let rep: { user: User; token: string };
  let otherRep: { user: User; token: string };
  let phoneSeq = 0;

  const phone = () => `+1415555${String(2000 + ++phoneSeq).padStart(4, '0')}`;

  async function sequence(data: Partial<Prisma.SequenceUncheckedCreateInput> = {}) {
    return db.sequence.create({
      data: {
        name: 'Speed to lead',
        channel: 'SMS',
        tiers: ['HOT', 'WARM', 'COLD'] as Tier[],
        steps: [
          { delayMinutes: 0, mode: 'ai', text: 'Hi {firstName}, {repName} from {company}. Book a call: {bookingLink}' },
          { delayMinutes: 24 * 60, mode: 'template', text: 'Hi {firstName}, still keen to chat? {bookingLink}' },
        ],
        ...data,
      },
    });
  }

  async function lead(data: Partial<Prisma.LeadUncheckedCreateInput> = {}): Promise<Lead> {
    const email = (data.email as string | undefined) ?? `lead-${randomUUID()}@acme.io`;
    const p = phone();
    return db.lead.create({
      data: {
        email,
        emailNormalized: email.toLowerCase(),
        source: 'test',
        firstName: 'Dana',
        phone: p,
        phoneE164: p,
        messagingConsent: true,
        country: 'US',
        tier: 'HOT',
        score: 80,
        status: 'ASSIGNED',
        ownerId: rep.user.id,
        message: 'Can we get a demo of the API?',
        ...data,
      },
    });
  }

  const enroll = (l: Lead) => followup.enroll(l.id);
  const messages = (leadId: string) => db.message.findMany({ where: { leadId }, orderBy: { createdAt: 'asc' } });
  const enrollmentOf = (leadId: string) => db.enrollment.findFirstOrThrow({ where: { leadId }, orderBy: { createdAt: 'desc' } });
  const sentCount = async (leadId: string, n: number) => (await db.message.count({ where: { leadId, direction: 'OUTBOUND', status: { in: ['SENT', 'DELIVERED'] } } })) >= n;

  beforeAll(async () => {
    await resetDb();
    await createSources();
    const app = await getApp();
    server = app.getHttpServer();
    followup = app.get(FollowupService);
    admin = await createUser(server, 'ADMIN');
    rep = await createUser(server, 'REP', ALWAYS);
    otherRep = await createUser(server, 'REP', ALWAYS);
    await startWorker();
  });
  afterAll(async () => {
    await stopWorker();
    await closeApp();
  });
  beforeEach(async () => {
    await db.meeting.deleteMany();
    await db.message.deleteMany();
    await db.enrollment.deleteMany();
    await db.sequence.deleteMany();
    await db.setting.upsert({ where: { key: 'followup' }, create: { key: 'followup', value: ANYTIME }, update: { value: ANYTIME } });
  });

  describe('end to end from the intake form', () => {
    it('texts a new lead with consent within the pipeline, with an AI message and a booking link', async () => {
      const team = await db.team.create({ data: { name: `Followup team ${randomUUID().slice(0, 4)}` } });
      await db.teamMember.create({ data: { teamId: team.id, userId: rep.user.id } });
      await db.routingRule.create({ data: { name: 'All', priority: 1, strategy: 'ROUND_ROBIN', teamId: team.id, conditions: { combinator: 'AND', rules: [] } } });
      await sequence();
      const email = emailWithFault('none');
      await request(server)
        .post('/api/v1/intake/form/website')
        .send({ email, first_name: 'Sam', phone: '(415) 555-0142 ', country: 'US', sms_consent: 'on', message: 'Interested in a demo for our team' })
        .expect(202);
      const l = await waitFor(() => db.lead.findFirst({ where: { emailNormalized: email } }), 15_000, 'lead');
      expect(l).toMatchObject({ phoneE164: '+14155550142', messagingConsent: true });
      await waitFor(() => sentCount(l.id, 1), 20_000, 'first text');
      const [first] = await messages(l.id);
      const e = await enrollmentOf(l.id);
      expect(first).toMatchObject({ direction: 'OUTBOUND', channel: 'SMS', stepIndex: 0, author: 'ai', status: 'DELIVERED' });
      expect(first!.body).toContain(`http://localhost:3000/book/${e.bookingToken}`);
      expect(first!.body).toContain('Sam');
      expect(first!.body).toMatch(/demo/);
      expect(e).toMatchObject({ status: 'ACTIVE', currentStep: 1 });
      expect(e.nextRunAt!.getTime() - Date.now()).toBeGreaterThan(23 * 3600 * 1000);
      const stats = await request(server).get('/api/v1/followup/stats').set(auth(admin.token)).expect(200);
      expect(stats.body.enrolled).toBeGreaterThanOrEqual(1);
      expect(stats.body.speedToLeadSeconds.p50).toBeLessThan(20);
    });

    it('does not text a lead without consent', async () => {
      await sequence();
      const l = await lead({ messagingConsent: false });
      expect(await enroll(l)).toEqual({ status: 'skipped', reason: 'No consent to SMS / WhatsApp messages' });
      await request(server).post(`/api/v1/leads/${l.id}/followup`).set(auth(admin.token)).send({}).expect(409);
    });

    it('fills in the E.164 number once enrichment knows the country', async () => {
      await sequence();
      const l = await lead({ phone: '030 1234567', phoneE164: null, country: 'DE' });
      expect((await enroll(l)).status).toBe('enrolled');
      expect((await db.lead.findUniqueOrThrow({ where: { id: l.id } })).phoneE164).toBe('+49301234567');
    });
  });

  describe('sequence engine', () => {
    it('sends every step in order and completes', async () => {
      await sequence({
        steps: [
          { delayMinutes: 0, mode: 'template', text: 'One {bookingLink}' },
          { delayMinutes: 0, mode: 'template', text: 'Two' },
          { delayMinutes: 0, mode: 'template', text: 'Three' },
        ],
      });
      const l = await lead();
      await enroll(l);
      await waitFor(async () => (await enrollmentOf(l.id)).status === 'COMPLETED', 15_000, 'completed');
      expect((await messages(l.id)).map((m) => [m.stepIndex, m.body.split(' ')[0]])).toEqual([
        [0, 'One'],
        [1, 'Two'],
        [2, 'Three'],
      ]);
    });

    it('a redelivered step never sends twice', async () => {
      await sequence();
      const l = await lead();
      await enroll(l);
      await waitFor(() => sentCount(l.id, 1), 15_000, 'first text');
      const e = await enrollmentOf(l.id);
      expect(await followup.runStep({ enrollmentId: e.id, step: 0 })).toEqual({ status: 'skipped' });
      expect(await db.message.count({ where: { leadId: l.id } })).toBe(1);
    });

    it('waits for the lead’s daytime', async () => {
      await sequence();
      const l = await lead({ country: 'IN' });
      await db.setting.update({ where: { key: 'followup' }, data: { value: { ...ANYTIME, sendFrom: '09:00', sendUntil: '10:00' } } });
      const e = await db.enrollment.create({ data: { leadId: l.id, sequenceId: (await db.sequence.findFirstOrThrow()).id, bookingToken: randomUUID() } });
      // 12:00 in Kolkata = 06:30 UTC: outside 09:00–10:00, so the step waits for 09:00 the next day.
      const res = await followup.runStep({ enrollmentId: e.id, step: 0 }, new Date('2027-03-02T06:30:00Z'));
      expect(res).toEqual({ status: 'deferred', at: new Date('2027-03-03T03:30:00Z') });
      expect((await db.enrollment.findUniqueOrThrow({ where: { id: e.id } })).nextRunAt).toEqual(new Date('2027-03-03T03:30:00Z'));
      expect(await db.message.count({ where: { leadId: l.id } })).toBe(0);
    });

    it('repairs a bad AI message once, then falls back to the template', async () => {
      await sequence();
      const repaired = await lead({ email: emailWithFault('repairable') });
      const fallback = await lead({ email: emailWithFault('persistent') });
      await enroll(repaired);
      await enroll(fallback);
      await waitFor(async () => (await sentCount(repaired.id, 1)) && sentCount(fallback.id, 1), 15_000, 'both texts');
      const [r] = await messages(repaired.id);
      const [f] = await messages(fallback.id);
      expect(r).toMatchObject({ author: 'ai' });
      expect((r!.meta as { attempts: unknown[] }).attempts).toHaveLength(2);
      expect(r!.body).not.toMatch(/\$/);
      expect(f).toMatchObject({ author: 'template' });
      expect(f!.body).toBe(`Hi Dana, ${rep.user.name} from Acme. Book a call: http://localhost:3000/book/${(await enrollmentOf(fallback.id)).bookingToken}`);
      expect((f!.meta as { fallback: boolean }).fallback).toBe(true);
    });

    it('a number the provider rejects ends the sequence as failed', async () => {
      await sequence();
      const l = await lead({ phone: '+14155550101', phoneE164: '+14155550101' });
      await enroll(l);
      await waitFor(async () => (await enrollmentOf(l.id)).status === 'FAILED', 15_000, 'failed');
      expect((await messages(l.id))[0]).toMatchObject({ status: 'FAILED', error: expect.stringContaining('not reachable') });
    });
  });

  describe('replies', () => {
    it('a reply stops the sequence; a request for a call gets the booking link', async () => {
      await sequence();
      const l = await lead();
      await enroll(l);
      await waitFor(() => sentCount(l.id, 1), 15_000, 'first text');
      await request(server).post(`/api/v1/leads/${l.id}/messages/simulate-inbound`).set(auth(rep.token)).send({ body: 'Sounds good, can we talk tomorrow?' }).expect(201);
      const e = await enrollmentOf(l.id);
      expect(e).toMatchObject({ status: 'REPLIED', stopReason: 'The lead replied' });
      // The next step was already scheduled; when it fires it finds the sequence over.
      expect(await followup.runStep({ enrollmentId: e.id, step: 1 })).toEqual({ status: 'skipped' });
      await waitFor(async () => (await messages(l.id)).length === 3, 15_000, 'auto reply');
      const all = await messages(l.id);
      expect(all[1]).toMatchObject({ direction: 'INBOUND', intent: 'meeting', status: 'RECEIVED' });
      expect(all[2]).toMatchObject({ direction: 'OUTBOUND', author: 'system' });
      expect(all[2]!.body).toContain(`/book/${e.bookingToken}`);
      const conv = await request(server).get(`/api/v1/leads/${l.id}/conversation`).set(auth(rep.token)).expect(200);
      expect(conv.body.enrollment).toMatchObject({ status: 'REPLIED', sequence: { name: 'Speed to lead' } });
      expect(conv.body.messages).toHaveLength(3);
      const types = (await db.activity.findMany({ where: { leadId: l.id } })).map((a) => a.type);
      expect(types).toEqual(expect.arrayContaining(['MESSAGE_SENT', 'MESSAGE_RECEIVED']));
    });

    it('a reply that arrives before a due step wins', async () => {
      await sequence({ steps: [{ delayMinutes: 0, mode: 'template', text: 'Hi {bookingLink}' }] });
      const l = await lead();
      const e = await db.enrollment.create({ data: { leadId: l.id, sequenceId: (await db.sequence.findFirstOrThrow()).id, bookingToken: randomUUID() } });
      await followup.handleInbound({ from: l.phoneE164!, body: 'Who is this?', channel: 'SMS', providerId: `in-${randomUUID()}` });
      expect(await followup.runStep({ enrollmentId: e.id, step: 0 })).toEqual({ status: 'skipped' });
      expect(await db.message.count({ where: { leadId: l.id, direction: 'OUTBOUND' } })).toBe(0);
    });

    it('STOP opts the lead out for good', async () => {
      await sequence();
      const l = await lead();
      await enroll(l);
      await waitFor(() => sentCount(l.id, 1), 15_000, 'first text');
      await request(server).post(`/api/v1/leads/${l.id}/messages/simulate-inbound`).set(auth(rep.token)).send({ body: 'STOP' }).expect(201);
      expect(await enrollmentOf(l.id)).toMatchObject({ status: 'OPTED_OUT' });
      expect((await db.lead.findUniqueOrThrow({ where: { id: l.id } })).optedOutAt).not.toBeNull();
      await request(server).post(`/api/v1/leads/${l.id}/messages`).set(auth(rep.token)).send({ body: 'Sorry to bother you' }).expect(409);
      await request(server).post(`/api/v1/leads/${l.id}/followup`).set(auth(rep.token)).send({}).expect(409);
      expect(await db.activity.count({ where: { leadId: l.id, type: 'OPTED_OUT' } })).toBe(1);
    });

    it('a rep reply takes over from the sequence', async () => {
      await sequence();
      const l = await lead();
      await enroll(l);
      await waitFor(() => sentCount(l.id, 1), 15_000, 'first text');
      const res = await request(server).post(`/api/v1/leads/${l.id}/messages`).set(auth(rep.token)).send({ body: 'Hi Dana, Mike here. Does Thursday work?' }).expect(201);
      expect(res.body).toMatchObject({ author: 'rep', status: 'DELIVERED' });
      expect(await enrollmentOf(l.id)).toMatchObject({ status: 'STOPPED', stopReason: 'A rep took over the conversation' });
    });

    it('reps only see their own leads’ conversations', async () => {
      const l = await lead();
      await request(server).get(`/api/v1/leads/${l.id}/conversation`).set(auth(otherRep.token)).expect(404);
      await request(server).post(`/api/v1/leads/${l.id}/messages`).set(auth(otherRep.token)).send({ body: 'hi' }).expect(404);
      await request(server).get(`/api/v1/leads/${l.id}/conversation`).set(auth(admin.token)).expect(200);
    });
  });

  describe('WhatsApp', () => {
    it('uses the approved template outside the 24-hour window and free text inside it', async () => {
      const contentSid = `HX${'a'.repeat(32)}`;
      await sequence({ channel: 'WHATSAPP', steps: [{ delayMinutes: 0, mode: 'ai', text: 'Hi {firstName}, book here: {bookingLink}', whatsappContentSid: contentSid }] });
      const l = await lead();
      await enroll(l);
      await waitFor(() => sentCount(l.id, 1), 15_000, 'template');
      const [first] = await messages(l.id);
      expect(first).toMatchObject({ channel: 'WHATSAPP', author: 'template', templateSid: contentSid });
      await request(server).post(`/api/v1/leads/${l.id}/messages`).set(auth(rep.token)).send({ body: 'Following up' }).expect(409);
      await followup.handleInbound({ from: l.phoneE164!, body: 'Hi! What does it cost?', channel: 'WHATSAPP', providerId: `in-${randomUUID()}` });
      const res = await request(server).post(`/api/v1/leads/${l.id}/messages`).set(auth(rep.token)).send({ body: 'Pricing depends on seats; happy to go through it.' }).expect(201);
      expect(res.body).toMatchObject({ channel: 'WHATSAPP', author: 'rep' });
    });
  });

  describe('Twilio webhooks', () => {
    const url = (path: string) => `http://localhost:4000/api/v1/inbound/twilio/${path}`;
    const sign = (path: string, params: Record<string, string>) => twilioSignature('twilio-test-token', url(path), params);

    it('accepts a signed inbound message once and rejects a bad signature', async () => {
      await sequence();
      const l = await lead();
      await enroll(l);
      await waitFor(() => sentCount(l.id, 1), 15_000, 'first text');
      const params = { MessageSid: `SM${randomUUID().replace(/-/g, '')}`, From: l.phoneE164!, To: '+15550001111', Body: 'Yes, interested' };
      await request(server).post('/api/v1/inbound/twilio/messages').type('form').set('x-twilio-signature', 'bad').send(params).expect(403);
      const ok = await request(server).post('/api/v1/inbound/twilio/messages').type('form').set('x-twilio-signature', sign('messages', params)).send(params).expect(200);
      expect(ok.text).toContain('<Response></Response>');
      await request(server).post('/api/v1/inbound/twilio/messages').type('form').set('x-twilio-signature', sign('messages', params)).send(params).expect(200);
      expect(await db.message.count({ where: { leadId: l.id, direction: 'INBOUND' } })).toBe(1);
      expect(await enrollmentOf(l.id)).toMatchObject({ status: 'REPLIED' });
    });

    it('status callbacks only move a message forward', async () => {
      const l = await lead();
      const m = await db.message.create({ data: { leadId: l.id, channel: 'SMS', direction: 'OUTBOUND', body: 'x', status: 'SENT', author: 'rep', providerId: 'SM-status-1' } });
      const send = (status: string) => {
        const p = { MessageSid: 'SM-status-1', MessageStatus: status };
        return request(server).post('/api/v1/inbound/twilio/status').type('form').set('x-twilio-signature', sign('status', p)).send(p).expect(204);
      };
      await send('delivered');
      expect((await db.message.findUniqueOrThrow({ where: { id: m.id } })).status).toBe('DELIVERED');
      await send('sent');
      expect((await db.message.findUniqueOrThrow({ where: { id: m.id } })).status).toBe('DELIVERED');
    });
  });

  describe('booking', () => {
    it('books a free slot, ends the sequence and qualifies the lead; the slot can’t be taken twice', async () => {
      await sequence();
      const l = await lead({ stage: 'NEW' });
      await enroll(l);
      const e = await enrollmentOf(l.id);
      const page = await request(server).get(`/api/v1/public/book/${e.bookingToken}`).expect(200);
      expect(page.body).toMatchObject({ firstName: 'Dana', repName: rep.user.name, provider: 'native', booked: null });
      expect(page.body.slots.length).toBeGreaterThan(5);
      const slot = page.body.slots[0] as string;
      const booked = await request(server).post(`/api/v1/public/book/${e.bookingToken}`).send({ startsAt: slot }).expect(201);
      expect(booked.body).toMatchObject({ status: 'booked', meeting: { startsAt: slot } });
      expect(await enrollmentOf(l.id)).toMatchObject({ status: 'BOOKED' });
      await waitFor(async () => (await db.lead.findUniqueOrThrow({ where: { id: l.id } })).stage === 'QUALIFIED', 5_000, 'qualified');
      expect(await db.activity.count({ where: { leadId: l.id, type: 'MEETING_BOOKED' } })).toBe(1);

      const again = await request(server).get(`/api/v1/public/book/${e.bookingToken}`).expect(200);
      expect(again.body.booked.startsAt).toBe(slot);

      const other = await lead();
      await enroll(other);
      const e2 = await enrollmentOf(other.id);
      await request(server).post(`/api/v1/public/book/${e2.bookingToken}`).send({ startsAt: slot }).expect(409);
      await request(server).get('/api/v1/public/book/not-a-token').expect(400);
    });

    it('Cal.com: a signed BOOKING_CREATED for the lead’s email books the meeting', async () => {
      await sequence();
      const l = await lead();
      await enroll(l);
      const body = JSON.stringify({
        triggerEvent: 'BOOKING_CREATED',
        payload: { uid: `cal-${randomUUID()}`, startTime: '2027-05-04T15:00:00.000Z', endTime: '2027-05-04T15:30:00.000Z', attendees: [{ email: l.email.toUpperCase() }], organizer: { email: rep.user.email } },
      });
      const sig = createHmac('sha256', 'cal-test-secret').update(body).digest('hex');
      await request(server).post('/api/v1/inbound/calcom').set('content-type', 'application/json').set('x-cal-signature-256', 'f'.repeat(64)).send(body).expect(401);
      const res = await request(server).post('/api/v1/inbound/calcom').set('content-type', 'application/json').set('x-cal-signature-256', sig).send(body).expect(200);
      expect(res.body.status).toBe('booked');
      const dup = await request(server).post('/api/v1/inbound/calcom').set('content-type', 'application/json').set('x-cal-signature-256', sig).send(body).expect(200);
      expect(dup.body.status).toBe('duplicate');
      expect(await db.meeting.findFirst({ where: { leadId: l.id } })).toMatchObject({ provider: 'calcom', userId: rep.user.id });
      expect(await enrollmentOf(l.id)).toMatchObject({ status: 'BOOKED' });
    });
  });

  describe('sequences API', () => {
    it('validates steps and protects sequences with history', async () => {
      await request(server)
        .post('/api/v1/sequences')
        .set(auth(admin.token))
        .send({ name: 'Bad', channel: 'SMS', tiers: ['HOT'], steps: [{ delayMinutes: 0, mode: 'template', text: 'Hi {name}' }] })
        .expect(400);
      await request(server).post('/api/v1/sequences').set(auth(rep.token)).send({}).expect(403);
      const created = await request(server)
        .post('/api/v1/sequences')
        .set(auth(admin.token))
        .send({ name: 'Warm nurture', channel: 'SMS', tiers: ['WARM'], steps: [{ delayMinutes: 0, mode: 'template', text: 'Hi {firstName} {bookingLink}' }] })
        .expect(201);
      await request(server).patch(`/api/v1/sequences/${created.body.id}`).set(auth(admin.token)).send({ enabled: false }).expect(200);
      const l = await lead();
      await db.enrollment.create({ data: { leadId: l.id, sequenceId: created.body.id, bookingToken: randomUUID(), status: 'COMPLETED' } });
      await request(server).delete(`/api/v1/sequences/${created.body.id}`).set(auth(admin.token)).expect(409);
      const list = await request(server).get('/api/v1/sequences').set(auth(rep.token)).expect(200);
      expect(list.body[0]).toMatchObject({ name: 'Warm nurture', enabled: false, stats: { enrolled: 1 } });
    });
  });
});
