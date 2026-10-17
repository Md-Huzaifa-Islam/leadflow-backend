import { JwtService } from '@nestjs/jwt';
import type { Prisma, User } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import { QueueService } from '../src/queues/queue.service';
import { AssignmentService } from '../src/routing/assignment.service';
import { createSources, createUser, db, resetDb } from './db';
import { closeApp, getApp } from './helpers';

const ALWAYS = { timezone: 'UTC', workStart: '00:00', workEnd: '24:00', workDays: [1, 2, 3, 4, 5, 6, 7] };

describe('CRM API', () => {
  let server: App;
  let engine: AssignmentService;
  let admin: { user: User; token: string };
  let manager: { user: User; token: string };
  let ana: { user: User; token: string };
  let ben: { user: User; token: string };
  let teamId: string;

  const as = (who: { token: string }) => ({ Authorization: `Bearer ${who.token}` });
  const get = (who: { token: string }, url: string) => request(server).get(`/api/v1${url}`).set(as(who));
  const post = (who: { token: string }, url: string, body: object = {}) => request(server).post(`/api/v1${url}`).set(as(who)).send(body);
  const patch = (who: { token: string }, url: string, body: object) => request(server).patch(`/api/v1${url}`).set(as(who)).send(body);

  async function lead(data: Partial<Prisma.LeadUncheckedCreateInput> = {}) {
    const email = data.email ?? `lead-${randomUUID().slice(0, 8)}@cloudnest.io`;
    return db.lead.create({ data: { email, emailNormalized: email, source: 'website', country: 'US', tier: 'WARM', score: 55, firstName: 'Lead', lastName: 'Person', ...data } });
  }
  async function owned(owner: User, data: Partial<Prisma.LeadUncheckedCreateInput> = {}) {
    const l = await lead(data);
    expect((await engine.assignTo(l.id, owner.id)).status).toBe('assigned');
    return l;
  }
  async function countersAreExact() {
    const rows = await db.$queryRaw<Array<{ name: string; open_lead_count: number; actual: bigint }>>`
      SELECT u.name, u.open_lead_count, (SELECT count(*) FROM leads l WHERE l.owner_id = u.id AND l.status = 'ASSIGNED')::bigint AS actual FROM users u`;
    for (const r of rows) expect([r.name, r.open_lead_count]).toEqual([r.name, Number(r.actual)]);
    const [doubles] = await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*)::bigint AS n FROM (SELECT lead_id FROM assignments WHERE active GROUP BY lead_id HAVING count(*) > 1) x`;
    expect(Number(doubles!.n)).toBe(0);
  }

  beforeAll(async () => {
    await resetDb();
    await createSources();
    const app = await getApp();
    server = app.getHttpServer();
    engine = app.get(AssignmentService);
    admin = await createUser(server, 'ADMIN');
    manager = await createUser(server, 'MANAGER');
    ana = await createUser(server, 'REP', { name: 'Ana', maxOpenLeads: 3, ...ALWAYS });
    ben = await createUser(server, 'REP', { name: 'Ben', maxOpenLeads: 100, ...ALWAYS });
    const team = await db.team.create({ data: { name: 'US Sales', members: { create: [{ userId: ana.user.id }, { userId: ben.user.id }] } } });
    teamId = team.id;
    await db.routingRule.create({ data: { name: 'Everyone', priority: 1, strategy: 'ROUND_ROBIN', teamId, conditions: { combinator: 'AND', rules: [] } } });
  });
  afterAll(closeApp);

  describe('leads', () => {
    it('lists with filters and search; reps only see their own leads', async () => {
      const hot = await owned(ana.user, { tier: 'HOT', score: 90, companyName: 'Searchable Corp', firstName: 'Ada', lastName: 'Lovelace' });
      await owned(ben.user, { tier: 'COLD', score: 10 });
      await lead({ status: 'UNASSIGNED', unassignedReason: 'test' });

      const all = await get(manager, '/leads').expect(200);
      expect(all.body).toMatchObject({ total: 3, page: 1, pageSize: 50 });
      expect((await get(manager, '/leads?tier=HOT').expect(200)).body.items.map((l: { id: string }) => l.id)).toEqual([hot.id]);
      expect((await get(manager, '/leads?q=searchable').expect(200)).body.total).toBe(1);
      expect((await get(manager, '/leads?q=ada%20love').expect(200)).body.total).toBe(1);
      expect((await get(manager, '/leads?owner=none&status=UNASSIGNED').expect(200)).body.total).toBe(1);
      expect((await get(manager, '/leads?sort=-score&pageSize=1').expect(200)).body.items[0].id).toBe(hot.id);
      expect((await get(manager, '/leads?tier=BOILING').expect(400)).body.error.code).toBe('VALIDATION_FAILED');

      const mine = await get(ana, '/leads').expect(200);
      expect(mine.body.items.map((l: { id: string }) => l.id)).toEqual([hot.id]);
      expect(mine.body.items[0].owner).toEqual({ id: ana.user.id, name: 'Ana' });
    });

    it('shows the full detail (timeline, assignment explanation, score attempts) and hides other reps’ leads', async () => {
      const l = await owned(ana.user);
      await db.scoreAttempt.create({ data: { leadId: l.id, provider: 'mock', model: 'm', promptVersion: 'v1', rawOutput: '{bad', valid: false, latencyMs: 5 } });
      const res = await get(ana, `/leads/${l.id}`).expect(200);
      expect(res.body.assignments[0]).toMatchObject({ active: true, user: { name: 'Ana' }, explanation: expect.stringContaining('Ana') });
      expect(res.body.activities[0]).toMatchObject({ type: 'ASSIGNED' });
      expect(res.body.scoreAttempts).toHaveLength(1);
      await get(ben, `/leads/${l.id}`).expect(404);
      await get(manager, `/leads/${l.id}`).expect(200);
    });

    it('moves stages, logs the change and keeps the capacity counter exact', async () => {
      const l = await owned(ben.user);
      const before = (await db.user.findUniqueOrThrow({ where: { id: ben.user.id } })).openLeadCount;

      const res = await patch(ben, `/leads/${l.id}`, { stage: 'CONTACTED', title: 'CTO' }).expect(200);
      expect(res.body).toMatchObject({ stage: 'CONTACTED', status: 'ASSIGNED', title: 'CTO', firstContactedAt: expect.any(String) });

      await patch(ben, `/leads/${l.id}`, { stage: 'WON' }).expect(200);
      expect(await db.lead.findUniqueOrThrow({ where: { id: l.id } })).toMatchObject({ status: 'CLOSED', stage: 'WON', closedAt: expect.any(Date) });
      expect((await db.user.findUniqueOrThrow({ where: { id: ben.user.id } })).openLeadCount).toBe(before - 1);

      await patch(ben, `/leads/${l.id}`, { stage: 'PROPOSAL' }).expect(200); // reopen
      expect(await db.lead.findUniqueOrThrow({ where: { id: l.id } })).toMatchObject({ status: 'ASSIGNED', closedAt: null });
      expect((await db.user.findUniqueOrThrow({ where: { id: ben.user.id } })).openLeadCount).toBe(before);

      const changes = await db.activity.findMany({ where: { leadId: l.id, type: 'STAGE_CHANGED' }, orderBy: { createdAt: 'asc' } });
      expect(changes.map((a) => a.payload)).toEqual([
        { from: 'NEW', to: 'CONTACTED' },
        { from: 'CONTACTED', to: 'WON' },
        { from: 'WON', to: 'PROPOSAL' },
      ]);
      await patch(ben, `/leads/${l.id}`, { ownerId: ana.user.id }).expect(400); // unknown field
      await patch(ana, `/leads/${l.id}`, { stage: 'LOST' }).expect(404);
      await countersAreExact();
    });

    it('refuses to reopen a lead whose owner is now at capacity', async () => {
      await db.lead.deleteMany({ where: { ownerId: ana.user.id } });
      await db.user.update({ where: { id: ana.user.id }, data: { openLeadCount: 0 } });
      const closed = await owned(ana.user);
      await patch(ana, `/leads/${closed.id}`, { stage: 'LOST' }).expect(200);
      for (let i = 0; i < 3; i++) await owned(ana.user); // Ana's capacity is 3
      const res = await patch(ana, `/leads/${closed.id}`, { stage: 'NEW' }).expect(409);
      expect(res.body.error.message).toContain('capacity');
      expect((await db.lead.findUniqueOrThrow({ where: { id: closed.id } })).status).toBe('CLOSED');
      await countersAreExact();
    });

    it('logs notes, calls and emails; a call counts as first contact', async () => {
      const l = await owned(ben.user);
      await post(ben, `/leads/${l.id}/activities`, { type: 'NOTE', body: 'Looked them up' }).expect(201);
      expect((await db.lead.findUniqueOrThrow({ where: { id: l.id } })).firstContactedAt).toBeNull();
      const call = await post(ben, `/leads/${l.id}/activities`, { type: 'CALL', body: 'Intro call, interested' }).expect(201);
      expect(call.body).toMatchObject({ type: 'CALL', payload: { body: 'Intro call, interested' }, actor: { name: 'Ben' } });
      expect((await db.lead.findUniqueOrThrow({ where: { id: l.id } })).firstContactedAt).not.toBeNull();
      await post(ben, `/leads/${l.id}/activities`, { type: 'ASSIGNED', body: 'x' }).expect(400);
    });

    it('reassigns to a chosen rep or via the rules, enforcing capacity and roles', async () => {
      const l = await owned(ben.user);
      await post(ben, `/leads/${l.id}/reassign`, { userId: ana.user.id }).expect(403);

      // Ana is full (3/3): a manual reassignment to her is refused and nothing changes.
      const full = await post(manager, `/leads/${l.id}/reassign`, { userId: ana.user.id }).expect(409);
      expect(full.body.error.message).toContain('capacity');
      expect((await db.lead.findUniqueOrThrow({ where: { id: l.id } })).ownerId).toBe(ben.user.id);

      await db.user.update({ where: { id: ana.user.id }, data: { maxOpenLeads: 10 } });
      const manual = await post(manager, `/leads/${l.id}/reassign`, { userId: ana.user.id }).expect(200);
      expect(manual.body).toMatchObject({ status: 'assigned', userId: ana.user.id, explanation: expect.stringMatching(/Manually assigned by .* → Ana/) });

      // Without a user the rules pick someone other than the current owner.
      const auto = await post(manager, `/leads/${l.id}/reassign`, {}).expect(200);
      expect(auto.body).toMatchObject({ status: 'assigned', userId: ben.user.id, explanation: expect.stringContaining('Reassigned on request') });
      const assignments = await db.assignment.findMany({ where: { leadId: l.id }, orderBy: { createdAt: 'asc' } });
      expect(assignments.map((a) => a.active)).toEqual([false, false, true]);
      await countersAreExact();
    });

    it('assigns an unassigned lead from the queue', async () => {
      const l = await lead({ status: 'UNASSIGNED', unassignedReason: 'nobody on shift' });
      const res = await post(manager, `/leads/${l.id}/reassign`, { userId: ben.user.id }).expect(200);
      expect(res.body.status).toBe('assigned');
      expect(await db.lead.findUniqueOrThrow({ where: { id: l.id } })).toMatchObject({ status: 'ASSIGNED', ownerId: ben.user.id, unassignedReason: null });
      await countersAreExact();
    });

    it('applies bulk stage changes and bulk reassignments with per-lead results', async () => {
      const a = await owned(ben.user);
      const b = await owned(ben.user);
      const stage = await post(ben, '/leads/bulk', { action: 'stage', ids: [a.id, b.id], stage: 'QUALIFIED' }).expect(200);
      expect(stage.body).toMatchObject({ total: 2, succeeded: 2 });
      expect((await db.lead.findMany({ where: { id: { in: [a.id, b.id] } } })).map((l) => l.stage)).toEqual(['QUALIFIED', 'QUALIFIED']);

      await post(ben, '/leads/bulk', { action: 'reassign', ids: [a.id] }).expect(403);
      const moved = await post(manager, '/leads/bulk', { action: 'reassign', ids: [a.id, b.id, randomUUID()], userId: ana.user.id }).expect(200);
      expect(moved.body).toMatchObject({ total: 3, succeeded: 2 });
      expect(moved.body.results[2]).toMatchObject({ ok: false });
      await post(manager, '/leads/bulk', { action: 'stage', ids: [a.id] }).expect(400);
      await countersAreExact();
    });

    it('queues a rescore job', async () => {
      const l = await owned(ben.user);
      const res = await post(ben, `/leads/${l.id}/rescore`).expect(202);
      const job = await (await getApp()).get(QueueService).get('score').getJob(res.body.jobId);
      expect(job?.data).toMatchObject({ leadId: l.id, rescore: true });
    });

    it('returns the pipeline board grouped by stage', async () => {
      const res = await get(manager, '/leads/pipeline').expect(200);
      expect(res.body.stages.map((s: { stage: string }) => s.stage)).toEqual(['NEW', 'CONTACTED', 'QUALIFIED', 'PROPOSAL', 'WON', 'LOST']);
      const total = res.body.stages.reduce((n: number, s: { count: number }) => n + s.count, 0);
      expect(total).toBe(await db.lead.count());
    });

    it('stores saved views per user', async () => {
      const view = await post(ana, '/saved-views', { name: 'My hot leads', filters: { tier: ['HOT'], owner: 'me' } }).expect(201);
      expect((await get(ana, '/saved-views').expect(200)).body).toHaveLength(1);
      expect((await get(ben, '/saved-views').expect(200)).body).toHaveLength(0);
      await request(server).delete(`/api/v1/saved-views/${view.body.id}`).set(as(ben)).expect(404);
      await request(server).delete(`/api/v1/saved-views/${view.body.id}`).set(as(ana)).expect(204);
    });

    it('requires the X-Requested-With header for cookie-authenticated writes', async () => {
      const l = await owned(ben.user);
      const cookie = `lf_session=${ben.token}`;
      await request(server).patch(`/api/v1/leads/${l.id}`).set('Cookie', cookie).send({ title: 'x' }).expect(403);
      await request(server).patch(`/api/v1/leads/${l.id}`).set('Cookie', cookie).set('X-Requested-With', 'fetch').send({ title: 'x' }).expect(200);
    });
  });

  describe('routing rules', () => {
    let euTeam: string;
    let lena: User;

    beforeAll(async () => {
      lena = (await createUser(server, 'REP', { name: 'Lena', ...ALWAYS })).user;
      euTeam = (await db.team.create({ data: { name: 'EU Sales', members: { create: [{ userId: lena.id }] } } })).id;
    });

    it('creates rules (admin only) and validates conditions and territories', async () => {
      const body = { name: 'EU', strategy: 'TERRITORY', teamId: euTeam, conditions: { combinator: 'AND', rules: [{ field: 'country', op: 'in', value: ['DE', 'FR'] }] }, territories: { DE: lena.id } };
      await post(manager, '/routing-rules', body).expect(403);
      await post(admin, '/routing-rules', { ...body, territories: { DE: ana.user.id } }).expect(400); // not in team
      await post(admin, '/routing-rules', { ...body, conditions: { combinator: 'XOR', rules: [] } }).expect(400);
      const created = await post(admin, '/routing-rules', body).expect(201);
      expect(created.body).toMatchObject({ priority: 2, summary: 'country is one of DE, FR' });
      const list = await get(manager, '/routing-rules').expect(200);
      expect(list.body.map((r: { name: string }) => r.name)).toEqual(['Everyone', 'EU']);
      await get(ana, '/routing-rules').expect(403);
    });

    it('simulates a sample lead: matched rule, rep and explanation, without side effects', async () => {
      const before = await db.assignment.count();
      const us = await post(manager, '/routing-rules/simulate', { country: 'DE', tier: 'HOT' }).expect(200);
      expect(us.body.rule.name).toBe('Everyone'); // catch-all has priority 1

      const rules = (await get(admin, '/routing-rules').expect(200)).body as Array<{ id: string; name: string }>;
      const reordered = await post(admin, '/routing-rules/reorder', { ids: [...rules].reverse().map((r) => r.id) }).expect(200);
      expect(reordered.body.map((r: { name: string; priority: number }) => [r.name, r.priority])).toEqual([
        ['EU', 1],
        ['Everyone', 2],
      ]);

      const eu = await post(manager, '/routing-rules/simulate', { country: 'DE' }).expect(200);
      expect(eu.body).toMatchObject({ rule: { name: 'EU', strategy: 'TERRITORY' }, rep: { id: lena.id, name: 'Lena' } });
      expect(eu.body.explanation).toMatch(/Rule 'EU' .*Lena/);
      expect(eu.body.evaluated.map((e: { matched: boolean }) => e.matched)).toEqual([true, true]);
      const other = await post(manager, '/routing-rules/simulate', { country: 'BR' }).expect(200);
      expect(other.body.rule.name).toBe('Everyone');
      expect(await db.assignment.count()).toBe(before);
    });

    it('updates, disables and deletes rules', async () => {
      const eu = (await get(admin, '/routing-rules').expect(200)).body.find((r: { name: string }) => r.name === 'EU');
      await patch(admin, `/routing-rules/${eu.id}`, { enabled: false }).expect(200);
      const sim = await post(manager, '/routing-rules/simulate', { country: 'DE' }).expect(200);
      expect(sim.body.rule.name).toBe('Everyone');
      await request(server).delete(`/api/v1/routing-rules/${eu.id}`).set(as(admin)).expect(204);
      await get(admin, `/routing-rules/${eu.id}`).expect(404);
    });
  });

  describe('settings', () => {
    it('reads and updates the scoring profile and SLA (admin only)', async () => {
      const initial = await get(ana, '/scoring-profile').expect(200);
      expect(initial.body).toMatchObject({ promptVersion: 'v1', slaHotMinutes: 15 });
      const body = { industries: ['SaaS'], sizes: ['1000+'], countries: ['US'], keywords: ['demo'], slaHotMinutes: 30 };
      await request(server).put('/api/v1/scoring-profile').set(as(manager)).send(body).expect(403);
      const updated = await request(server).put('/api/v1/scoring-profile').set(as(admin)).send(body).expect(200);
      expect(updated.body).toMatchObject(body);
      expect(await (await getApp()).get(AssignmentService).slaMinutes()).toBe(30);
      await request(server).put('/api/v1/scoring-profile').set(as(admin)).send({ ...body, sizes: ['huge'] }).expect(400);
    });

    it('manages users: create with teams, update, deactivate (never delete)', async () => {
      const body = { email: 'New.Rep@Test.dev', name: 'New Rep', role: 'REP', password: 'Sup3rSecret!', maxOpenLeads: 25, timezone: 'Europe/Berlin', teamIds: [teamId] };
      await post(manager, '/users', body).expect(403);
      await post(admin, '/users', { ...body, timezone: 'Mars/Olympus' }).expect(400);
      const created = await post(admin, '/users', body).expect(201);
      expect(created.body).toMatchObject({ email: 'new.rep@test.dev', maxOpenLeads: 25, teams: [{ id: teamId, name: 'US Sales' }] });
      expect(created.body).not.toHaveProperty('passwordHash');
      await post(admin, '/users', body).expect(409);
      await request(server).post('/api/v1/auth/login').send({ email: 'new.rep@test.dev', password: 'Sup3rSecret!' }).expect(200);

      const updated = await patch(admin, `/users/${created.body.id}`, { weight: 3, teamIds: [] }).expect(200);
      expect(updated.body).toMatchObject({ weight: 3, teams: [] });
      const off = await request(server).delete(`/api/v1/users/${created.body.id}`).set(as(admin)).expect(200);
      expect(off.body.active).toBe(false);
      await request(server).delete(`/api/v1/users/${admin.user.id}`).set(as(admin)).expect(400);
      expect((await get(ana, '/users').expect(200)).body.length).toBeGreaterThan(3);
    });

    it('manages teams and protects teams used by rules', async () => {
      const t = await post(admin, '/teams', { name: 'APAC', memberIds: [ben.user.id] }).expect(201);
      expect(t.body.members).toEqual([expect.objectContaining({ id: ben.user.id, name: 'Ben' })]);
      expect(await db.rotationCursor.findUnique({ where: { teamId: t.body.id } })).not.toBeNull();
      const renamed = await patch(admin, `/teams/${t.body.id}`, { name: 'APAC Sales', memberIds: [] }).expect(200);
      expect(renamed.body).toMatchObject({ name: 'APAC Sales', members: [] });
      await request(server).delete(`/api/v1/teams/${teamId}`).set(as(admin)).expect(409);
      await request(server).delete(`/api/v1/teams/${t.body.id}`).set(as(admin)).expect(204);
    });

    it('manages intake sources and generates an embed snippet', async () => {
      const src = await post(admin, '/intake-sources', { key: 'landing-page', type: 'FORM', name: 'Landing page' }).expect(201);
      expect(src.body.endpoint).toBe('http://localhost:4000/api/v1/intake/form/landing-page');
      await post(admin, '/intake-sources', { key: 'Bad Key', type: 'FORM', name: 'x' }).expect(400);
      const embed = await get(manager, `/intake-sources/${src.body.id}/embed`).expect(200);
      expect(embed.body.html).toContain('action="http://localhost:4000/api/v1/intake/form/landing-page"');
      expect(embed.body.html).toContain('Idempotency-Key');
      await request(server).post('/api/v1/intake/form/landing-page').send({ email: 'embed@example.org' }).expect(202);
      await request(server).delete(`/api/v1/intake-sources/${src.body.id}`).set(as(admin)).expect(204);
      expect((await db.intakeSource.findUniqueOrThrow({ where: { id: src.body.id } })).active).toBe(false); // has events → deactivated
      await request(server).post('/api/v1/intake/form/landing-page').send({ email: 'embed2@example.org' }).expect(404);
    });

    it('manages webhook endpoints and only reveals the secret on creation', async () => {
      const created = await post(admin, '/webhooks', { url: 'https://hooks.example.com/leadflow', events: ['lead.created', 'lead.assigned'] }).expect(201);
      expect(created.body.secret).toMatch(/^whsec_/);
      const list = await get(admin, '/webhooks').expect(200);
      expect(list.body[0]).not.toHaveProperty('secret');
      expect(list.body[0].secretHint).toBe(`${created.body.secret.slice(0, 10)}…`);
      await post(admin, '/webhooks', { url: 'ftp://x.example.com', events: ['lead.created'] }).expect(400);
      await post(admin, '/webhooks', { url: 'https://x.example.com', events: ['lead.deleted'] }).expect(400);
      await get(manager, '/webhooks').expect(403);
    });
  });

  describe('analytics', () => {
    it('computes the dashboard overview', async () => {
      await resetDb();
      const rep = await db.user.create({ data: { email: 'r@a.dev', name: 'Rep A', role: 'REP', passwordHash: 'x', maxOpenLeads: 10, openLeadCount: 0 } });
      const now = Date.now();
      const mk = (i: number, data: Partial<Prisma.LeadUncheckedCreateInput>) => ({ email: `a${i}@x.io`, emailNormalized: `a${i}@x.io`, source: 'website', createdAt: new Date(now - 3600_000), ...data });
      await db.lead.createMany({
        data: [
          mk(1, { tier: 'HOT', stage: 'WON', status: 'CLOSED', ownerId: rep.id, firstContactedAt: new Date(now - 3600_000 + 10 * 60_000) }),
          mk(2, { tier: 'WARM', status: 'ASSIGNED', ownerId: rep.id, firstContactedAt: new Date(now - 3600_000 + 30 * 60_000) }),
          mk(3, { tier: 'COLD', source: 'partner', status: 'UNASSIGNED' }),
          mk(4, { source: 'partner', createdAt: new Date(now - 90 * 24 * 3600_000) }), // outside the window
        ],
      });
      await db.user.update({ where: { id: rep.id }, data: { openLeadCount: 1 } });
      const ids = (await db.lead.findMany({ where: { ownerId: rep.id }, orderBy: { email: 'asc' } })).map((l) => l.id);
      await db.assignment.createMany({
        data: [
          { leadId: ids[0]!, userId: rep.id, explanation: 'x', latencyMs: 100, ruleId: null },
          { leadId: ids[1]!, userId: rep.id, explanation: 'x', latencyMs: 300, ruleId: null },
        ],
      });
      const r = await db.routingRule.create({ data: { name: 'r', priority: 1, strategy: 'ROUND_ROBIN', conditions: {}, team: { create: { name: 'T' } } } });
      await db.assignment.updateMany({ data: { ruleId: r.id } });

      const u = await db.user.create({ data: { email: 'm@a.dev', name: 'M', role: 'MANAGER', passwordHash: 'x' } });
      const token = (await getApp()).get(JwtService).sign({ sub: u.id, email: u.email, role: 'MANAGER' });
      const res = await request(server).get('/api/v1/analytics/overview').set('Authorization', `Bearer ${token}`).expect(200);
      expect(res.body.totals).toEqual({ leads: 3, hot: 1, won: 1, unassignedNow: 1, openNow: 1 });
      expect(res.body.tierDistribution).toEqual([
        { tier: 'HOT', count: 1 },
        { tier: 'WARM', count: 1 },
        { tier: 'COLD', count: 1 },
        { tier: 'UNSCORED', count: 0 },
      ]);
      expect(res.body.speedToLead).toEqual({ medianMinutes: 20, p90Minutes: 28, contacted: 2 });
      expect(res.body.assignmentLatency).toEqual({ p50Ms: 200, p95Ms: 290, count: 2 });
      expect(res.body.repWorkload).toEqual([{ id: rep.id, name: 'Rep A', active: true, teams: [], open: 1, capacity: 10 }]);
      expect(res.body.conversionBySource).toEqual([
        { source: 'website', total: 2, won: 1, lost: 0, rate: 0.5 },
        { source: 'partner', total: 1, won: 0, lost: 0, rate: 0 },
      ]);
      expect(res.body.leadsPerDay.sources).toEqual(['partner', 'website']);
      expect(res.body.leadsPerDay.days.length).toBeGreaterThanOrEqual(30);
      const sum = res.body.leadsPerDay.days.reduce((n: number, d: Record<string, number>) => n + (d.website ?? 0) + (d.partner ?? 0), 0);
      expect(sum).toBe(3);

      await request(server).get('/api/v1/analytics/overview?from=2026-02-01&to=2026-01-01').set('Authorization', `Bearer ${token}`).expect(400);
    });
  });
});
