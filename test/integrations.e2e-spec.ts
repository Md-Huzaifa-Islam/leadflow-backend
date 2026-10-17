// Fast retries for the backoff assertions; read when the app boots.
process.env.WEBHOOK_BACKOFF_MS = '100';
process.env.WEBHOOK_MAX_ATTEMPTS = '3';
process.env.QUEUE_PREFIX = `leadflow-test-int-${Date.now()}`;

import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import type { User } from '@prisma/client';

const { createSources, createUser, db, resetDb } = require('./db') as typeof import('./db');
const { closeApp, getApp } = require('./helpers') as typeof import('./helpers');
const { startWorker, stopWorker, waitFor } = require('./worker') as typeof import('./worker');
const { verifyWebhook } = require('../src/shared') as typeof import('../src/shared');

interface Received {
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
  at: number;
}

describe('integrations: outbound webhooks and CRM sync', () => {
  let server: App;
  let hooks: Server;
  let hookUrl: string;
  const received: Received[] = [];
  /** path → status codes to answer in order (then 200). */
  const script = new Map<string, number[]>();
  let admin: { token: string };
  let rep: { user: User; token: string };
  let rep2: { user: User; token: string };
  const as = (who: { token: string }) => ({ Authorization: `Bearer ${who.token}` });

  beforeAll(async () => {
    await resetDb();
    await createSources();
    hooks = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ path: req.url!, headers: req.headers, body, at: Date.now() });
        const status = script.get(req.url!)?.shift() ?? 200;
        res.writeHead(status).end(status === 200 ? 'ok' : 'nope');
      });
    });
    await new Promise<void>((r) => hooks.listen(0, '127.0.0.1', r));
    hookUrl = `http://127.0.0.1:${(hooks.address() as AddressInfo).port}`;
    server = (await getApp()).getHttpServer();
    admin = await createUser(server, 'ADMIN');
    rep = await createUser(server, 'REP', { name: 'Rita', timezone: 'UTC', workStart: '00:00', workEnd: '24:00', workDays: [1, 2, 3, 4, 5, 6, 7] });
    rep2 = await createUser(server, 'REP', { name: 'Sam', timezone: 'UTC', workStart: '00:00', workEnd: '24:00', workDays: [1, 2, 3, 4, 5, 6, 7] });
    await startWorker();
  });
  afterAll(async () => {
    await stopWorker();
    await closeApp();
    await new Promise((r) => hooks.close(r));
  });

  async function newLead() {
    const email = `int-${randomUUID().slice(0, 8)}@cloudnest.io`;
    return db.lead.create({ data: { email, emailNormalized: email, source: 'website', firstName: 'Ivy', lastName: 'Int', tier: 'WARM', score: 60 } });
  }
  const assign = (leadId: string, userId = rep.user.id) => request(server).post(`/api/v1/leads/${leadId}/reassign`).set(as(admin)).send({ userId }).expect(200);

  describe('outbound webhooks', () => {
    it('delivers subscribed events with a valid HMAC signature', async () => {
      const ep = await request(server).post('/api/v1/webhooks').set(as(admin)).send({ url: `${hookUrl}/ok`, events: ['lead.assigned', 'lead.status_changed'] }).expect(201);
      const lead = await newLead();
      await assign(lead.id);

      const hit = await waitFor(async () => received.find((r) => r.path === '/ok' && r.headers['x-leadflow-event'] === 'lead.assigned'));
      expect(verifyWebhook(ep.body.secret, hit.body, String(hit.headers['x-leadflow-signature']))).toBe(true);
      expect(verifyWebhook('wrong-secret', hit.body, String(hit.headers['x-leadflow-signature']))).toBe(false);
      const payload = JSON.parse(hit.body);
      expect(payload).toMatchObject({ event: 'lead.assigned', id: hit.headers['x-leadflow-delivery'], data: { lead: { id: lead.id, owner: { name: 'Rita' } }, repName: 'Rita' } });

      const delivery = await waitFor(async () => {
        const d = await db.webhookDelivery.findUnique({ where: { id: payload.id } });
        return d?.status === 'SUCCESS' ? d : null;
      });
      expect(delivery).toMatchObject({ attempts: 1, responseStatus: 200 });

      // Unsubscribed events are not sent.
      await request(server).post(`/api/v1/leads/${lead.id}/activities`).set(as(rep)).send({ type: 'NOTE', body: 'x' }).expect(201);
      await request(server).patch(`/api/v1/leads/${lead.id}`).set(as(rep)).send({ stage: 'CONTACTED' }).expect(200);
      await waitFor(async () => received.find((r) => r.path === '/ok' && r.headers['x-leadflow-event'] === 'lead.status_changed'));
      expect(received.filter((r) => r.path === '/ok').map((r) => r.headers['x-leadflow-event'])).toEqual(['lead.assigned', 'lead.status_changed']);
      await request(server).patch(`/api/v1/webhooks/${ep.body.id}`).set(as(admin)).send({ active: false }).expect(200);
    });

    it('retries failures with exponential backoff until delivered', async () => {
      script.set('/flaky', [500, 503]);
      await request(server).post('/api/v1/webhooks').set(as(admin)).send({ url: `${hookUrl}/flaky`, events: ['lead.assigned'] }).expect(201);
      await assign((await newLead()).id);
      const hits = await waitFor(async () => {
        const h = received.filter((r) => r.path === '/flaky');
        return h.length === 3 ? h : null;
      });
      const [g1, g2] = [hits[1]!.at - hits[0]!.at, hits[2]!.at - hits[1]!.at];
      expect(g1).toBeGreaterThanOrEqual(90); // 100 ms
      expect(g2).toBeGreaterThanOrEqual(180); // 200 ms
      const id = JSON.parse(hits[0]!.body).id;
      const d = await waitFor(async () => {
        const row = await db.webhookDelivery.findUnique({ where: { id } });
        return row?.status === 'SUCCESS' ? row : null;
      });
      expect(d.attempts).toBe(3);
    });

    it('marks a delivery FAILED after the last attempt and lets an admin redeliver it', async () => {
      script.set('/down', [500, 500, 500]);
      const ep = await request(server).post('/api/v1/webhooks').set(as(admin)).send({ url: `${hookUrl}/down`, events: ['lead.assigned'] }).expect(201);
      await assign((await newLead()).id);
      const failed = await waitFor(async () => db.webhookDelivery.findFirst({ where: { endpointId: ep.body.id, status: 'FAILED' } }));
      expect(failed).toMatchObject({ attempts: 3, responseStatus: 500, lastError: expect.stringContaining('HTTP 500') });

      const list = await request(server).get(`/api/v1/webhooks/${ep.body.id}/deliveries`).set(as(admin)).expect(200);
      expect(list.body[0]).toMatchObject({ id: failed.id, status: 'FAILED' });
      await request(server).post(`/api/v1/webhooks/deliveries/${failed.id}/redeliver`).set(as(admin)).expect(202);
      await waitFor(async () => (await db.webhookDelivery.findUnique({ where: { id: failed.id } }))?.status === 'SUCCESS');

      await request(server).post(`/api/v1/webhooks/${ep.body.id}/test`).set(as(admin)).expect(202);
      await waitFor(async () => received.find((r) => r.path === '/down' && r.headers['x-leadflow-event'] === 'webhook.test'));
    });
  });

  describe('CRM sync (mock HubSpot)', () => {
    it('pushes a contact when a lead is assigned and updates it on stage changes', async () => {
      const lead = await newLead();
      await assign(lead.id);
      const contact = await waitFor(() => db.mockCrmContact.findUnique({ where: { email: lead.email } }));
      expect(contact).toMatchObject({ firstName: 'Ivy', lifecycleStage: 'lead', leadStatus: 'NEW', ownerEmail: rep.user.email, leadScore: 60 });
      await waitFor(async () => (await db.lead.findUnique({ where: { id: lead.id } }))?.crmExternalId === contact.id);
      expect(await db.activity.count({ where: { leadId: lead.id, type: 'CRM_SYNCED' } })).toBe(1);

      await request(server).patch(`/api/v1/leads/${lead.id}`).set(as(rep)).send({ stage: 'QUALIFIED' }).expect(200);
      await waitFor(async () => (await db.mockCrmContact.findUnique({ where: { email: lead.email } }))?.lifecycleStage === 'salesqualifiedlead');
      const logs = await request(server).get(`/api/v1/crm/sync-logs?leadId=${lead.id}`).set(as(admin)).expect(200);
      expect(logs.body.every((l: { direction: string; status: string }) => l.direction === 'PUSH' && l.status === 'SUCCESS')).toBe(true);
    });

    it('pulls stage changes made in the CRM and applies them with exact capacity counters', async () => {
      const lead = await newLead();
      await assign(lead.id, rep2.user.id);
      const contact = await waitFor(() => db.mockCrmContact.findUnique({ where: { email: lead.email } }));
      const before = (await db.user.findUniqueOrThrow({ where: { id: rep2.user.id } })).openLeadCount;

      // A rep marks the deal won "in HubSpot".
      await request(server).patch(`/api/v1/mock-crm/contacts/${contact.id}`).set(as(admin)).send({ lifecycleStage: 'customer' }).expect(200);
      await request(server).post('/api/v1/crm/pull').set(as(admin)).expect(202);
      await waitFor(async () => (await db.lead.findUnique({ where: { id: lead.id } }))?.stage === 'WON');

      expect(await db.lead.findUniqueOrThrow({ where: { id: lead.id } })).toMatchObject({ status: 'CLOSED' });
      expect((await db.user.findUniqueOrThrow({ where: { id: rep2.user.id } })).openLeadCount).toBe(before - 1);
      const change = await db.activity.findFirstOrThrow({ where: { leadId: lead.id, type: 'STAGE_CHANGED' } });
      expect(change).toMatchObject({ actorId: null, payload: { from: 'NEW', to: 'WON', via: 'crm' } });
      await waitFor(() => db.crmSyncLog.findFirst({ where: { leadId: lead.id, direction: 'PULL', status: 'SUCCESS' } }));

      const status = await request(server).get('/api/v1/crm/status').set(as(admin)).expect(200);
      expect(status.body).toMatchObject({ provider: 'mock', enabled: true, lastPullAt: expect.any(String) });

      // A second pull sees nothing new and changes nothing.
      const stagesBefore = await db.activity.count({ where: { type: 'STAGE_CHANGED' } });
      await request(server).post('/api/v1/crm/pull').set(as(admin)).expect(202);
      await new Promise((r) => setTimeout(r, 500));
      expect(await db.activity.count({ where: { type: 'STAGE_CHANGED' } })).toBe(stagesBefore);
    });

    it('lists mock contacts for the fake HubSpot page (managers and admins only)', async () => {
      const res = await request(server).get('/api/v1/mock-crm/contacts?q=cloudnest').set(as(admin)).expect(200);
      expect(res.body.length).toBeGreaterThanOrEqual(2);
      await request(server).get('/api/v1/mock-crm/contacts').set(as(rep)).expect(403);
    });
  });
});
