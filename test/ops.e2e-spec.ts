import { Worker } from 'bullmq';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import type { App } from 'supertest/types';
import { EventsService } from '../src/events/events.service';
import { QueueService } from '../src/queues/queue.service';
import { RedisService } from '../src/redis/redis.service';
import { createSources, createUser, db, resetDb } from './db';
import { closeApp, getApp } from './helpers';
import { startWorker, stopWorker, waitFor } from './worker';

describe('ops and live stream', () => {
  let server: App;
  let manager: { token: string };
  let rep: { token: string };
  const as = (who: { token: string }) => ({ Authorization: `Bearer ${who.token}` });

  beforeAll(async () => {
    await resetDb();
    await createSources();
    server = (await getApp()).getHttpServer();
    manager = await createUser(server, 'MANAGER');
    rep = await createUser(server, 'REP');
  });
  afterAll(async () => {
    await stopWorker();
    await closeApp();
  });

  it('reports queue counts and is limited to managers and admins', async () => {
    await request(server).get('/api/v1/ops/queues').set(as(rep)).expect(403);
    const res = await request(server).get('/api/v1/ops/queues').set(as(manager)).expect(200);
    expect(res.body.queues.map((q: { name: string }) => q.name)).toEqual(['intake', 'enrich', 'score', 'route', 'sla', 'import', 'crm-sync', 'webhooks', 'followup']);
    expect(res.body.queues[0].counts).toMatchObject({ waiting: expect.any(Number), active: expect.any(Number), failed: expect.any(Number) });
  });

  it('lists a poison job with its error and retries it', async () => {
    const app = await getApp();
    const queue = app.get(QueueService).get('webhooks');
    const job = await queue.add('poison', { leadId: 'x' }, { attempts: 1 });
    const redis = app.get(RedisService);
    const failing = new Worker('webhooks', async () => { throw new Error('Endpoint exploded'); }, { connection: redis.create('test-failing'), prefix: redis.key('bull') });
    await waitFor(async () => (await queue.getJob(job.id!))?.isFailed());
    await failing.close();

    const failed = await request(server).get('/api/v1/ops/jobs/failed?queue=webhooks').set(as(manager)).expect(200);
    expect(failed.body.find((j: { id: string }) => j.id === job.id)).toMatchObject({ queue: 'webhooks', name: 'poison', failedReason: 'Endpoint exploded', attemptsMade: 1 });

    const retried = await request(server).post(`/api/v1/ops/jobs/${job.id}/retry`).set(as(manager)).send({ queue: 'webhooks' }).expect(200);
    expect(retried.body.state).toBe('waiting');
    await request(server).post(`/api/v1/ops/jobs/${job.id}/retry`).set(as(manager)).send({ queue: 'webhooks' }).expect(409);
    await request(server).post('/api/v1/ops/jobs/nope/retry').set(as(manager)).send({ queue: 'webhooks' }).expect(404);
    await request(server).post(`/api/v1/ops/jobs/${job.id}/retry`).set(as(manager)).send({ queue: 'nope' }).expect(400);
    await job.remove();
  });

  it('replays a failed intake event after its source mapping is fixed', async () => {
    await db.intakeSource.create({ data: { key: 'crm-x', type: 'WEBHOOK', name: 'CRM X', fieldMap: { email: 'contact.mail' } } });
    const bad = await request(server).post('/api/v1/intake/webhook/crm-x').send({ person: { email: 'replay@cloudnest.io' } }).expect(422);
    const eventId = bad.body.error.details.intakeEventId;

    const events = await request(server).get('/api/v1/ops/intake-events?status=FAILED').set(as(manager)).expect(200);
    expect(events.body.find((e: { id: string }) => e.id === eventId)).toMatchObject({ status: 'FAILED', source: { key: 'crm-x' } });

    await db.intakeSource.update({ where: { key: 'crm-x' }, data: { fieldMap: { email: 'person.email' } } });
    await startWorker();
    await request(server).post(`/api/v1/ops/intake-events/${eventId}/replay`).set(as(manager)).expect(202);
    const event = await waitFor(async () => {
      const e = await db.intakeEvent.findUnique({ where: { id: eventId } });
      return e?.status === 'PROCESSED' ? e : null;
    });
    expect(await db.lead.findUniqueOrThrow({ where: { id: event.leadId! } })).toMatchObject({ email: 'replay@cloudnest.io', source: 'crm-x' });

    // Replaying a processed event merges into the existing lead instead of duplicating it.
    await request(server).post(`/api/v1/ops/intake-events/${eventId}/replay`).set(as(manager)).expect(202);
    await waitFor(async () => (await db.intakeEvent.findUnique({ where: { id: eventId } }))?.status === 'DUPLICATE');
    expect(await db.lead.count({ where: { email: 'replay@cloudnest.io' } })).toBe(1);
  });

  it('streams lead events over SSE to signed-in users', async () => {
    const app = await getApp();
    await request(server).get('/api/v1/stream').expect(401);
    const httpServer = app.getHttpServer();
    if (!httpServer.listening) await new Promise<void>((r) => httpServer.listen(0, r));
    const { port } = httpServer.address() as AddressInfo;

    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/stream`, { headers: as(manager), signal: controller.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    // The subscription is live once the response has started; publish from "another process".
    await app.get(EventsService).publish('lead.created', '00000000-0000-0000-0000-000000000001', { source: 'website' });

    let text = '';
    const deadline = Date.now() + 5_000;
    while (!text.includes('lead.created') && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    controller.abort();
    expect(text).toContain('event: lead.created');
    expect(text).toContain('"leadId":"00000000-0000-0000-0000-000000000001"');
  });
});
