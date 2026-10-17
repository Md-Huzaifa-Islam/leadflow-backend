import { Test, type TestingModule } from '@nestjs/testing';
import type { Prisma, Strategy, Tier } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { QUEUES } from '../src/queues/queue-names';
import { QueueService } from '../src/queues/queue.service';
import { AssignmentService } from '../src/routing/assignment.service';
import { RouteProcessor } from '../src/routing/route.processor';
import { SlaProcessor } from '../src/routing/sla.processor';
import { RoutingModule } from '../src/routing/routing.module';
import { ConfigModule } from '../src/config/config.module';
import { EventsModule } from '../src/events/events.module';
import { PrismaModule } from '../src/prisma/prisma.module';
import { QueuesModule } from '../src/queues/queues.module';
import { RedisModule } from '../src/redis/redis.module';
import { db, resetDb } from './db';

const ALWAYS = { timezone: 'UTC', workStart: '00:00', workEnd: '24:00', workDays: [1, 2, 3, 4, 5, 6, 7] };
const CATCH_ALL = { combinator: 'AND', rules: [] };

describe('routing engine', () => {
  let ctx: TestingModule;
  let engine: AssignmentService;

  beforeAll(async () => {
    // The engine alone, without BullMQ workers: the tests drive it directly.
    ctx = await Test.createTestingModule({
      imports: [ConfigModule, PrismaModule, RedisModule, QueuesModule, EventsModule, RoutingModule],
    }).compile();
    engine = ctx.get(AssignmentService);
  });
  afterAll(() => ctx.close());
  beforeEach(resetDb);

  let n = 0;
  async function team(reps: Array<{ name: string; max?: number; weight?: number; active?: boolean; hours?: Partial<typeof ALWAYS> }>) {
    const t = await db.team.create({ data: { name: `Team ${++n}` } });
    const users = [];
    for (const r of reps) {
      const u = await db.user.create({
        data: { email: `${r.name.toLowerCase()}-${n}-${randomUUID().slice(0, 6)}@t.dev`, name: r.name, passwordHash: 'x', maxOpenLeads: r.max ?? 1000, weight: r.weight ?? 1, active: r.active ?? true, ...ALWAYS, ...r.hours },
      });
      await db.teamMember.create({ data: { teamId: t.id, userId: u.id } });
      users.push(u);
    }
    return { team: t, users, byName: Object.fromEntries(users.map((u) => [u.name, u])) };
  }

  async function rule(teamId: string, strategy: Strategy, conditions: object = CATCH_ALL, extra: Partial<Prisma.RoutingRuleUncheckedCreateInput> = {}) {
    return db.routingRule.create({ data: { name: `${strategy} rule`, priority: extra.priority ?? 1, strategy, teamId, conditions: conditions as Prisma.InputJsonValue, ...extra } });
  }

  async function leads(count: number, data: Partial<Prisma.LeadUncheckedCreateInput> = {}) {
    const rows = Array.from({ length: count }, (_, i) => {
      const email = `lead-${randomUUID()}@acme.io`;
      return { email, emailNormalized: email, source: 'test', tier: 'COLD' as Tier, score: 20, country: 'US', firstName: `L${i}`, ...data };
    });
    await db.lead.createMany({ data: rows });
    return db.lead.findMany({ where: { emailNormalized: { in: rows.map((r) => r.emailNormalized) } }, orderBy: { firstName: 'asc' } });
  }

  async function invariants() {
    const [doubles] = await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*)::bigint AS n FROM (SELECT lead_id FROM assignments WHERE active GROUP BY lead_id HAVING count(*) > 1) x`;
    const counters = await db.$queryRaw<Array<{ name: string; open_lead_count: number; max_open_leads: number; actual: bigint }>>`
      SELECT u.name, u.open_lead_count, u.max_open_leads, (SELECT count(*) FROM leads l WHERE l.owner_id = u.id AND l.status = 'ASSIGNED')::bigint AS actual FROM users u`;
    const mismatched = await db.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*)::bigint AS n FROM leads l LEFT JOIN assignments a ON a.lead_id = l.id AND a.active
      WHERE (l.owner_id IS NULL) <> (a.id IS NULL) OR (a.id IS NOT NULL AND a.user_id <> l.owner_id)`;
    expect(Number(doubles!.n)).toBe(0);
    expect(Number(mismatched[0]!.n)).toBe(0);
    for (const c of counters) {
      expect(c.open_lead_count).toBe(Number(c.actual));
      expect(c.open_lead_count).toBeLessThanOrEqual(c.max_open_leads);
    }
  }

  const ownerCounts = async () =>
    Object.fromEntries((await db.user.findMany({ select: { name: true, openLeadCount: true } })).map((u) => [u.name, u.openLeadCount]));

  it('assigns with a readable explanation and records everything atomically', async () => {
    const { byName, team: t } = await team([{ name: 'Ana' }, { name: 'Ben' }]);
    await rule(t.id, 'ROUND_ROBIN', { combinator: 'AND', rules: [{ field: 'country', op: 'eq', value: 'US' }] }, { name: 'US inbound' });
    const [lead] = await leads(1);
    const result = await engine.route(lead!.id);
    expect(result).toMatchObject({ status: 'assigned', userName: 'Ana', explanation: "Rule 'US inbound' (country equals US) → Round robin → Ana (next in rotation)" });
    const saved = await db.lead.findUniqueOrThrow({ where: { id: lead!.id } });
    expect(saved).toMatchObject({ ownerId: byName.Ana!.id, status: 'ASSIGNED' });
    expect(await db.activity.count({ where: { leadId: lead!.id, type: 'ASSIGNED' } })).toBe(1);
    expect((await db.rotationCursor.findUniqueOrThrow({ where: { teamId: t.id } })).lastAssignedUserId).toBe(byName.Ana!.id);
    await invariants();
  });

  it('is idempotent: routing an assigned lead again changes nothing', async () => {
    const { team: t } = await team([{ name: 'Ana' }, { name: 'Ben' }]);
    await rule(t.id, 'ROUND_ROBIN');
    const [lead] = await leads(1);
    await engine.route(lead!.id);
    expect(await engine.route(lead!.id)).toMatchObject({ status: 'already_assigned' });
    expect(await db.assignment.count()).toBe(1);
    await invariants();
  });

  it('never double-assigns under concurrent routing of the same leads (and round robin stays exact)', async () => {
    const { team: t } = await team([{ name: 'Ana' }, { name: 'Ben' }, { name: 'Cy' }]);
    await rule(t.id, 'ROUND_ROBIN');
    const batch = await leads(150);
    // Every lead is routed by three racing callers at once, in waves of 25 leads (75
    // concurrent transactions), roughly what 8 worker processes produce in production.
    const results = [];
    for (let i = 0; i < batch.length; i += 25) {
      const wave = batch.slice(i, i + 25);
      results.push(...(await Promise.all(wave.flatMap((l) => [engine.route(l.id), engine.route(l.id), engine.route(l.id)]))));
    }
    expect(results.filter((r) => r.status === 'assigned')).toHaveLength(150);
    expect(results.filter((r) => r.status === 'already_assigned')).toHaveLength(300);
    expect(await db.assignment.count({ where: { active: true } })).toBe(150);
    expect(await ownerCounts()).toEqual({ Ana: 50, Ben: 50, Cy: 50 });
    await invariants();
  }, 60_000);

  it('respects capacity and sends overflow to the unassigned queue with a reason', async () => {
    const { team: t } = await team([{ name: 'Ana', max: 2 }, { name: 'Ben', max: 3 }]);
    await rule(t.id, 'LEAST_LOADED');
    const batch = await leads(8);
    const results = await Promise.all(batch.map((l) => engine.route(l.id)));
    expect(results.filter((r) => r.status === 'assigned')).toHaveLength(5);
    const queued = results.filter((r) => r.status === 'unassigned');
    expect(queued).toHaveLength(3);
    expect(queued[0]).toMatchObject({ reason: 'LEAST_LOADED rule: all eligible reps are at capacity' });
    expect(await ownerCounts()).toEqual({ Ana: 2, Ben: 3 });
    expect(await db.lead.count({ where: { status: 'UNASSIGNED' } })).toBe(3);
    await invariants();
  });

  it('the sweeper assigns queued leads once capacity frees up', async () => {
    const { byName, team: t } = await team([{ name: 'Ana', max: 1 }]);
    await rule(t.id, 'ROUND_ROBIN');
    const batch = await leads(3);
    for (const l of batch) await engine.route(l.id);
    expect(await db.lead.count({ where: { status: 'UNASSIGNED' } })).toBe(2);
    await db.user.update({ where: { id: byName.Ana!.id }, data: { maxOpenLeads: 3 } });
    expect(await ctx.get(RouteProcessor).sweep()).toEqual({ checked: 2, assigned: 2 });
    expect(await db.lead.count({ where: { status: 'ASSIGNED' } })).toBe(3);
    await invariants();
  });

  it('distributes by weight with smooth weighted round robin', async () => {
    const { team: t } = await team([{ name: 'Ana', weight: 3 }, { name: 'Ben', weight: 1 }]);
    await rule(t.id, 'WEIGHTED');
    for (const l of await leads(40)) await engine.route(l.id);
    expect(await ownerCounts()).toEqual({ Ana: 30, Ben: 10 });
  });

  it('least loaded picks the rep with the fewest open leads', async () => {
    const { byName, team: t } = await team([{ name: 'Ana' }, { name: 'Ben' }]);
    await rule(t.id, 'LEAST_LOADED');
    await db.user.update({ where: { id: byName.Ana!.id }, data: { openLeadCount: 5 } });
    // Make the counter honest for the invariant check.
    await leads(5, { ownerId: byName.Ana!.id, status: 'ASSIGNED' }).then(async (ls) =>
      db.assignment.createMany({ data: ls.map((l) => ({ leadId: l.id, userId: byName.Ana!.id, explanation: 'seed' })) }),
    );
    const [lead] = await leads(1);
    expect(await engine.route(lead!.id)).toMatchObject({ userName: 'Ben', explanation: expect.stringContaining('Least loaded → Ben (0 open leads)') });
    await invariants();
  });

  it('territory routes by country and falls back to round robin when the owner is full', async () => {
    const { byName, team: t } = await team([{ name: 'Ana', max: 1 }, { name: 'Ben' }, { name: 'Cy' }]);
    await rule(t.id, 'TERRITORY', CATCH_ALL, { territories: { DE: byName.Cy!.id, FR: byName.Ana!.id } });
    const [de] = await leads(1, { country: 'DE' });
    expect(await engine.route(de!.id)).toMatchObject({ userName: 'Cy', explanation: expect.stringContaining('Territory → Cy (owns DE)') });
    const [fr1, fr2] = await leads(2, { country: 'FR' });
    expect(await engine.route(fr1!.id)).toMatchObject({ userName: 'Ana' });
    expect(await engine.route(fr2!.id)).toMatchObject({ explanation: expect.stringMatching(/Territory owner unavailable → round robin → .* \(skipped Ana: at capacity\)/) });
    await invariants();
  });

  it('skips inactive reps and reps outside their working hours', async () => {
    const { team: t } = await team([
      { name: 'Ana', active: false },
      { name: 'Ben', hours: { workDays: [] } },
      { name: 'Cy' },
    ]);
    await rule(t.id, 'ROUND_ROBIN');
    for (const l of await leads(3)) expect(await engine.route(l.id)).toMatchObject({ userName: 'Cy' });
  });

  it('queues the lead when nobody is on shift, naming who is off', async () => {
    const { team: t } = await team([{ name: 'Ana', hours: { workDays: [] } }]);
    await rule(t.id, 'ROUND_ROBIN', CATCH_ALL, { name: 'Night' });
    const [lead] = await leads(1);
    expect(await engine.route(lead!.id)).toEqual({ status: 'unassigned', reason: 'Night: no rep within working hours (Ana off shift)', ruleId: expect.any(String) });
  });

  it('assigns a lead that waited longer than an INT4 of milliseconds', async () => {
    const { team: t, byName } = await team([{ name: 'Ana' }]);
    await rule(t.id, 'ROUND_ROBIN');
    const [old] = await leads(1, { createdAt: new Date(Date.now() - 40 * 24 * 3600_000), status: 'UNASSIGNED' });
    expect(await engine.route(old!.id)).toMatchObject({ status: 'assigned', userId: byName.Ana!.id, latencyMs: 2_147_483_647 });
  });

  it('uses rule priority and queues leads no rule matches', async () => {
    const eu = await team([{ name: 'Eva' }]);
    const us = await team([{ name: 'Sam' }]);
    await rule(us.team.id, 'ROUND_ROBIN', { combinator: 'AND', rules: [{ field: 'country', op: 'eq', value: 'US' }] }, { priority: 2, name: 'US' });
    await rule(eu.team.id, 'ROUND_ROBIN', { combinator: 'AND', rules: [{ field: 'tier', op: 'eq', value: 'HOT' }] }, { priority: 1, name: 'Hot first' });
    const [hotUs] = await leads(1, { tier: 'HOT', country: 'US' });
    const [coldUs] = await leads(1, { country: 'US' });
    const [coldFr] = await leads(1, { country: 'FR' });
    expect(await engine.route(hotUs!.id)).toMatchObject({ userName: 'Eva' });
    expect(await engine.route(coldUs!.id)).toMatchObject({ userName: 'Sam' });
    expect(await engine.route(coldFr!.id)).toMatchObject({ status: 'unassigned', reason: 'No routing rule matched' });
  });

  it('the simulator returns the matched rule and rep without changing anything', async () => {
    const { team: t } = await team([{ name: 'Ana' }, { name: 'Ben' }]);
    await rule(t.id, 'ROUND_ROBIN', { combinator: 'AND', rules: [{ field: 'industry', op: 'in', value: ['SaaS', 'Fintech'] }] }, { name: 'Software' });
    const sim = await engine.simulate({ industry: 'Fintech', country: 'US' });
    expect(sim).toMatchObject({ rule: { name: 'Software', strategy: 'ROUND_ROBIN' }, rep: { name: 'Ana' }, explanation: expect.stringContaining('Round robin → Ana') });
    expect(sim.evaluated).toEqual([expect.objectContaining({ name: 'Software', matched: true })]);
    expect(await db.assignment.count()).toBe(0);
    expect((await engine.simulate({ industry: 'Retail' })).rule).toBeNull();
  });

  describe('SLA', () => {
    afterEach(() => jest.useRealTimers());

    async function hotLead() {
      const { byName, team: t } = await team([{ name: 'Ana' }, { name: 'Ben' }]);
      await rule(t.id, 'ROUND_ROBIN');
      const [lead] = await leads(1, { tier: 'HOT', score: 90 });
      const result = await engine.route(lead!.id);
      if (result.status !== 'assigned') throw new Error('expected assignment');
      return { lead: lead!, result, byName };
    }

    it('schedules an SLA check when a HOT lead is assigned', async () => {
      const { result } = await hotLead();
      const job = await ctx.get(QueueService).get(QUEUES.SLA).getJob(`sla-${result.assignmentId}`);
      expect(job?.opts.delay).toBe(15 * 60_000);
    });

    it('reassigns an uncontacted HOT lead after the SLA window (fake timers) and notifies', async () => {
      const { lead, result, byName } = await hotLead();
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask', 'performance'] });
      jest.setSystemTime(Date.now() + 16 * 60_000);
      const job = { data: { leadId: lead.id, assignmentId: result.assignmentId } } as never;
      const outcome = (await ctx.get(SlaProcessor).process(job)) as { status: string; reassignment: { status: string; userName: string; explanation: string } };
      expect(outcome.status).toBe('breached');
      expect(outcome.reassignment).toMatchObject({ status: 'assigned', userName: 'Ben' });
      expect(outcome.reassignment.explanation).toMatch(/^SLA breach: Ana did not contact this HOT lead within 15 min → Rule/);
      const saved = await db.lead.findUniqueOrThrow({ where: { id: lead.id } });
      expect(saved.ownerId).toBe(byName.Ben!.id);
      expect(await db.assignment.findUniqueOrThrow({ where: { id: result.assignmentId } })).toMatchObject({ active: false });
      expect((await db.activity.findMany({ where: { leadId: lead.id } })).map((a) => a.type)).toEqual(expect.arrayContaining(['SLA_BREACHED', 'REASSIGNED']));
      expect(await ownerCounts()).toEqual({ Ana: 0, Ben: 1 });
      await invariants();
    });

    it('does nothing before the window or once the lead was contacted', async () => {
      const { lead, result } = await hotLead();
      const sla = ctx.get(SlaProcessor);
      expect(await sla.check({ leadId: lead.id, assignmentId: result.assignmentId }, new Date(Date.now() + 5 * 60_000))).toEqual({ status: 'not_due' });
      await db.lead.update({ where: { id: lead.id }, data: { firstContactedAt: new Date() } });
      expect(await sla.check({ leadId: lead.id, assignmentId: result.assignmentId }, new Date(Date.now() + 60 * 60_000))).toEqual({ status: 'met' });
    });

    it('keeps the current owner when no other rep is available', async () => {
      const { lead, result, byName } = await hotLead();
      await db.user.update({ where: { id: byName.Ben!.id }, data: { active: false } });
      const outcome = await ctx.get(SlaProcessor).check({ leadId: lead.id, assignmentId: result.assignmentId }, new Date(Date.now() + 20 * 60_000));
      expect(outcome).toMatchObject({ status: 'breached', reassignment: { status: 'no_alternative' } });
      expect((await db.lead.findUniqueOrThrow({ where: { id: lead.id } })).ownerId).toBe(byName.Ana!.id);
      await invariants();
    });
  });
});
