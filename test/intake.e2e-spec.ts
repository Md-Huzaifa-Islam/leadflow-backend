import request from 'supertest';
import type { App } from 'supertest/types';
import { createSources, createUser, db, resetDb } from './db';
import { closeApp, getApp } from './helpers';
import { startWorker, stopWorker, waitFor } from './worker';

describe('intake', () => {
  let server: App;

  beforeAll(async () => {
    await resetDb();
    await createSources();
    server = (await getApp()).getHttpServer();
    await startWorker();
  });
  afterAll(async () => {
    await stopWorker();
    await closeApp();
  });

  const form = (body: object, key = 'website') => request(server).post(`/api/v1/intake/form/${key}`).send(body);
  const leadFor = (email: string) => waitFor(() => db.lead.findUnique({ where: { emailNormalized: email } }), 10_000, `lead ${email}`);

  describe('form endpoint', () => {
    it('responds 202 fast, stores the raw event and creates the lead asynchronously', async () => {
      const res = await form({ email: 'Ada@NorthwindSoftware.io', first_name: 'Ada', last_name: 'Lovelace', company: 'Northwind', message: 'Need a demo' }).expect(202);
      expect(res.body).toMatchObject({ status: 'accepted', intakeEventId: expect.any(String), correlationId: expect.any(String) });

      const event = await db.intakeEvent.findUniqueOrThrow({ where: { id: res.body.intakeEventId } });
      expect(event.rawPayload).toMatchObject({ email: 'Ada@NorthwindSoftware.io', first_name: 'Ada' });

      const lead = await leadFor('ada@northwindsoftware.io');
      expect(lead).toMatchObject({ firstName: 'Ada', lastName: 'Lovelace', companyName: 'Northwind', domain: 'northwindsoftware.io', status: 'NEW', source: 'website', correlationId: res.body.correlationId });
      await waitFor(async () => (await db.intakeEvent.findUnique({ where: { id: event.id } }))?.status === 'PROCESSED');
      expect(await db.activity.count({ where: { leadId: lead.id, type: 'CREATED' } })).toBe(1);
    });

    it('accepts urlencoded posts from plain HTML forms and splits a full name', async () => {
      await request(server).post('/api/v1/intake/form/website').type('form').send('email=grace%40acmeanalytics.com&name=Grace%20Brewster%20Hopper').expect(202);
      expect(await leadFor('grace@acmeanalytics.com')).toMatchObject({ firstName: 'Grace', lastName: 'Brewster Hopper' });
    });

    it('allows cross-origin posts from any site (embedded forms)', async () => {
      const res = await form({ email: 'cors@example.org' }).set('Origin', 'https://customer-site.example').expect(202);
      expect(res.headers['access-control-allow-origin']).toBe('*');
    });

    it('rejects an invalid lead with 422 but keeps the failed event for ops', async () => {
      const res = await form({ email: 'not-an-email', first_name: 'X' }).expect(422);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.details.issues[0].path).toBe('email');
      const event = await db.intakeEvent.findUniqueOrThrow({ where: { id: res.body.error.details.intakeEventId } });
      expect(event).toMatchObject({ status: 'FAILED', leadId: null });
    });

    it('returns 404 for unknown or wrong-type sources', async () => {
      await form({ email: 'x@y.io' }, 'nope').expect(404);
      await form({ email: 'x@y.io' }, 'partner').expect(404); // webhook source on the form endpoint
    });
  });

  describe('webhook endpoint', () => {
    it('maps nested fields with the source’s JSON-path field map', async () => {
      await request(server)
        .post('/api/v1/intake/webhook/partner')
        .send({ contact: { email: 'linus@freightloop.com', first: 'Linus', last: 'Berg', roles: ['Head of Ops', 'Buyer'] }, company: { name: 'FreightLoop BV' } })
        .expect(202);
      expect(await leadFor('linus@freightloop.com')).toMatchObject({ firstName: 'Linus', lastName: 'Berg', companyName: 'FreightLoop BV', title: 'Head of Ops' });
    });
  });

  describe('idempotency', () => {
    it('returns the original result for a repeated Idempotency-Key', async () => {
      const first = await form({ email: 'idem@cloudnest.io' }).set('Idempotency-Key', 'abc-1').expect(202);
      const second = await form({ email: 'idem@cloudnest.io' }).set('Idempotency-Key', 'abc-1').expect(202);
      expect(second.body).toMatchObject({ intakeEventId: first.body.intakeEventId, replayed: true });
      expect(await db.intakeEvent.count({ where: { idempotencyKey: 'abc-1' } })).toBe(1);
    });

    it('handles concurrent requests with the same key', async () => {
      const results = await Promise.all(Array.from({ length: 8 }, () => form({ email: 'race-idem@cloudnest.io' }).set('Idempotency-Key', 'race-1')));
      expect(results.every((r) => r.status === 202)).toBe(true);
      expect(new Set(results.map((r) => r.body.intakeEventId)).size).toBe(1);
      expect(await db.intakeEvent.count({ where: { idempotencyKey: 'race-1' } })).toBe(1);
    });
  });

  describe('dedup', () => {
    it('merges Gmail address variants and only fills empty fields', async () => {
      await form({ email: 'jane.doe@gmail.com', first_name: 'Jane', company: 'Original Co' }).expect(202);
      const lead = await leadFor('janedoe@gmail.com');
      const dup = await form({ email: 'Jane.Doe+webinar@googlemail.com', last_name: 'Doe', company: 'Overwrite Attempt' }).expect(202);
      await waitFor(async () => (await db.intakeEvent.findUnique({ where: { id: dup.body.intakeEventId } }))?.status === 'DUPLICATE');

      const merged = await db.lead.findUniqueOrThrow({ where: { id: lead.id } });
      expect(merged).toMatchObject({ lastName: 'Doe', companyName: 'Original Co' });
      const activity = await db.activity.findFirstOrThrow({ where: { leadId: lead.id, type: 'DUPLICATE_MERGED' } });
      expect(activity.payload).toMatchObject({ matchedOn: 'email', filled: ['lastName'] });
      expect(await db.lead.count({ where: { emailNormalized: 'janedoe@gmail.com' } })).toBe(1);
    });

    it('merges the same person at the same company domain with a different email', async () => {
      await form({ email: 'p.kim@vaultguard.io', first_name: 'Paula', last_name: 'Kim' }).expect(202);
      const lead = await leadFor('p.kim@vaultguard.io');
      const dup = await form({ email: 'paula@vaultguard.io', first_name: 'paula', last_name: 'KIM', phone: '+1 555 0100' }).expect(202);
      await waitFor(async () => (await db.intakeEvent.findUnique({ where: { id: dup.body.intakeEventId } }))?.status === 'DUPLICATE');
      expect(await db.lead.count({ where: { domain: 'vaultguard.io' } })).toBe(1);
      expect((await db.lead.findUniqueOrThrow({ where: { id: lead.id } })).phone).toBe('+1 555 0100');
    });

    it('creates exactly one lead under a burst of concurrent duplicates', async () => {
      const results = await Promise.all(Array.from({ length: 20 }, (_, i) => form({ email: `Burst+${i}@gmail.com`, first_name: 'Burst' })));
      expect(results.every((r) => r.status === 202)).toBe(true);
      await waitFor(async () => (await db.intakeEvent.count({ where: { id: { in: results.map((r) => r.body.intakeEventId) }, status: { in: ['PROCESSED', 'DUPLICATE'] } } })) === 20);
      expect(await db.lead.count({ where: { emailNormalized: 'burst@gmail.com' } })).toBe(1);
      expect(await db.intakeEvent.count({ where: { id: { in: results.map((r) => r.body.intakeEventId) }, status: 'PROCESSED' } })).toBe(1);
    });

    it('queues enrichment only for new leads', async () => {
      const queue = (await import('../src/queues/queue-names')).QUEUES.ENRICH;
      const { QueueService } = await import('../src/queues/queue.service');
      const lead = await db.lead.findUniqueOrThrow({ where: { emailNormalized: 'burst@gmail.com' } });
      const jobs = await (await getApp()).get(QueueService).get(queue).getJobs(['waiting', 'delayed', 'active', 'completed', 'failed']);
      expect(jobs.filter((j) => j.data.leadId === lead.id)).toHaveLength(1);
    });
  });

  describe('CSV import', () => {
    const csv = ['Email,First,Last,Company,Country', 'one@datapulse.io,One,Person,DataPulse,NL', 'bad-email,Two,Person,X,US', 'three@zenithhr.com,Three,Person,Zenith,usa', 'four@zenithhr.com,Four,Person,Zenith,us'].join('\n');

    it('requires a manager or admin', async () => {
      await request(server).post('/api/v1/imports/csv/preview').attach('file', Buffer.from(csv), 'leads.csv').expect(401);
      const rep = await createUser(server, 'REP');
      await request(server).post('/api/v1/imports/csv/preview').set('Authorization', `Bearer ${rep.token}`).attach('file', Buffer.from(csv), 'leads.csv').expect(403);
    });

    it('previews headers and imports valid rows with a per-row error report', async () => {
      const manager = await createUser(server, 'MANAGER');
      const auth = { Authorization: `Bearer ${manager.token}` };
      const preview = await request(server).post('/api/v1/imports/csv/preview').set(auth).attach('file', Buffer.from(csv), 'leads.csv').expect(201);
      expect(preview.body).toMatchObject({ headers: ['Email', 'First', 'Last', 'Company', 'Country'], totalRows: 4 });

      const upload = await request(server)
        .post('/api/v1/imports/csv')
        .set(auth)
        .field('mapping', JSON.stringify({ email: 'Email', firstName: 'First', lastName: 'Last', companyName: 'Company', country: 'Country' }))
        .attach('file', Buffer.from(csv), 'leads.csv')
        .expect(201);
      expect(upload.body).not.toHaveProperty('content');

      const done = await waitFor(async () => {
        const r = await db.csvImport.findUniqueOrThrow({ where: { id: upload.body.id } });
        return r.status === 'COMPLETED' ? r : null;
      });
      expect(done).toMatchObject({ total: 4, succeeded: 2, failed: 2, content: null });
      expect(done.errors).toEqual([
        { row: 3, error: expect.stringContaining('email') },
        { row: 4, error: expect.stringContaining('country') },
      ]);
      expect(await leadFor('one@datapulse.io')).toMatchObject({ country: 'NL', source: 'csv-import' });
      expect(await leadFor('four@zenithhr.com')).toMatchObject({ country: 'US' });
    });

    it('rejects an upload without an email column mapping', async () => {
      const manager = await createUser(server, 'ADMIN');
      await request(server)
        .post('/api/v1/imports/csv')
        .set('Authorization', `Bearer ${manager.token}`)
        .field('mapping', JSON.stringify({ firstName: 'First' }))
        .attach('file', Buffer.from(csv), 'leads.csv')
        .expect(400);
    });
  });
});
