import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma, type Lead, type RoutingRule, type Strategy } from '@prisma/client';
import { ENV, type Env } from '../config/env';
import { EventsService } from '../events/events.service';
import { PrismaService, type Tx } from '../prisma/prisma.service';
import { QUEUES } from '../queues/queue-names';
import { QueueService } from '../queues/queue.service';
import { describeGroup, evaluateGroup, type ConditionGroup, type RuleSubject } from '../shared';
import { isWithinWorkingHours, leastLoaded, roundRobin, territory, weighted, type Candidate, type Pick } from './strategies';

export type RouteMode = 'route' | 'reassign';

export interface RouteOptions {
  correlationId?: string;
  /** `reassign` moves an owned lead to someone else (SLA breach, manager action). */
  mode?: RouteMode;
  /** Prefix for the explanation, e.g. "SLA breach: not contacted within 15 min". */
  reasonPrefix?: string;
  actorId?: string | null;
  now?: Date;
}

export type RouteResult =
  | { status: 'assigned'; userId: string; userName: string; ruleId: string | null; assignmentId: string; explanation: string; latencyMs: number }
  | { status: 'unassigned'; reason: string; ruleId?: string }
  | { status: 'no_alternative'; reason: string }
  | { status: 'already_assigned'; userId: string | null }
  | { status: 'skipped'; reason: string };

/** Thrown inside the transaction to roll it back when another worker won the lead. */
class LostRace extends Error {}
const LOCKED = Symbol('locked');

interface RepRow {
  id: string;
  name: string;
  weight: number;
  open_lead_count: number;
  max_open_leads: number;
  timezone: string;
  work_start: string;
  work_end: string;
  work_days: number[];
}

/** SKIP LOCKED attempts before queueing on the cursor lock (FOR UPDATE) for a fair, prompt hand-off. */
const MAX_SKIP_LOCKED_RETRIES = 3;
/** `latency_ms` is INT4: a lead that waited ~25+ days in the unassigned queue would overflow it. */
const MAX_LATENCY_MS = 2_147_483_647;
export const clampLatency = (ms: number) => Math.min(MAX_LATENCY_MS, Math.max(0, ms));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The routing engine. One assignment = one transaction:
 *
 *  1. evaluate rules in priority order → matched rule + team;
 *  2. `SELECT … FROM rotation_cursors WHERE team_id = $1 FOR UPDATE SKIP LOCKED` — if another
 *     worker holds the team's cursor we back off and retry instead of queueing on the lock;
 *  3. the strategy orders eligible reps (active, within working hours);
 *  4. reserve capacity with `UPDATE users SET open_lead_count = open_lead_count + 1
 *     WHERE id = $1 AND open_lead_count < max_open_leads` — first rep that succeeds wins;
 *  5. claim the lead with `UPDATE leads SET owner_id = $1 … WHERE id = $2 AND owner_id IS NULL`
 *     — zero rows means another worker already assigned it, so everything rolls back
 *     (including the capacity reservation);
 *  6. insert the Assignment (a partial unique index allows one active row per lead);
 *  7. advance the cursor and record a human-readable explanation.
 */
@Injectable()
export class AssignmentService {
  private readonly logger = new Logger(AssignmentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queues: QueueService,
    private readonly events: EventsService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async route(leadId: string, opts: RouteOptions = {}): Promise<RouteResult> {
    for (let attempt = 1; ; attempt++) {
      const blocking = attempt > MAX_SKIP_LOCKED_RETRIES;
      const result = await this.tryRoute(leadId, opts, blocking);
      if (result !== LOCKED) {
        await this.afterCommit(leadId, result, opts);
        return result;
      }
      // Cursor busy: a tiny jittered pause, then try again (blocking after a few tries).
      await sleep(1 + Math.random() * 3);
    }
  }

  /**
   * Manual assignment to a specific rep (manager action, bulk reassign). Same guarantees as
   * routing: the lead row is locked, capacity is reserved with a conditional update, and the
   * previous owner's counter and assignment are released in the same transaction.
   */
  async assignTo(leadId: string, userId: string, opts: { actorId?: string | null; actorName?: string; now?: Date } = {}): Promise<RouteResult> {
    const now = opts.now ?? new Date();
    const result = await this.prisma.$transaction(async (tx): Promise<RouteResult> => {
      const [lead] = await tx.$queryRaw<Array<{ id: string; owner_id: string | null; status: string; created_at: Date }>>`
        SELECT id, owner_id, status, created_at FROM leads WHERE id = ${leadId}::uuid FOR UPDATE`;
      if (!lead) return { status: 'skipped', reason: 'Lead not found' };
      if (lead.status === 'CLOSED') return { status: 'skipped', reason: 'Lead is closed' };
      if (lead.owner_id === userId) return { status: 'already_assigned', userId };
      const user = await tx.user.findUnique({ where: { id: userId }, select: { id: true, name: true, active: true } });
      if (!user?.active) return { status: 'skipped', reason: 'Rep not found or inactive' };

      const reserved = await tx.$executeRaw`
        UPDATE users SET open_lead_count = open_lead_count + 1
        WHERE id = ${userId}::uuid AND active AND open_lead_count < max_open_leads`;
      if (reserved !== 1) return { status: 'no_alternative', reason: `${user.name} is at capacity` };

      if (lead.owner_id) {
        await tx.assignment.updateMany({ where: { leadId, active: true }, data: { active: false, endedAt: now } });
        await tx.$executeRaw`UPDATE users SET open_lead_count = open_lead_count - 1 WHERE id = ${lead.owner_id}::uuid AND open_lead_count > 0`;
      }
      await tx.lead.update({ where: { id: leadId }, data: { ownerId: userId, status: 'ASSIGNED', assignedAt: now, unassignedReason: null } });
      const explanation = `Manually assigned${opts.actorName ? ` by ${opts.actorName}` : ''} → ${user.name}`;
      const latencyMs = clampLatency(now.getTime() - lead.created_at.getTime());
      const assignment = await tx.assignment.create({ data: { leadId, userId, explanation, latencyMs, createdAt: now } });
      await tx.activity.create({
        data: {
          leadId,
          actorId: opts.actorId ?? null,
          type: lead.owner_id ? 'REASSIGNED' : 'ASSIGNED',
          payload: { userId, repName: user.name, explanation, previousOwnerId: lead.owner_id ?? undefined, manual: true },
          createdAt: now,
        },
      });
      return { status: 'assigned', userId, userName: user.name, ruleId: null, assignmentId: assignment.id, explanation, latencyMs };
    });
    await this.afterCommit(leadId, result, {});
    return result;
  }

  /** Runs the routing rules against a lead without changing anything (the UI simulator). */
  async simulate(subject: RuleSubject, now = new Date()) {
    const rules = await this.enabledRules();
    const evaluated = rules.map((r) => ({ id: r.id, name: r.name, priority: r.priority, matched: evaluateGroup(r.conditions as unknown as ConditionGroup, subject) }));
    const rule = rules.find((r, i) => evaluated[i]!.matched);
    if (!rule) return { evaluated, rule: null, rep: null, explanation: 'No routing rule matched → unassigned queue' };
    const cursor = await this.prisma.rotationCursor.findUnique({ where: { teamId: rule.teamId } });
    const reps = await this.teamReps(this.prisma, rule.teamId, []);
    const { eligible, offHours } = this.eligible(reps, now);
    const pick = this.pick(rule, eligible, cursor?.lastAssignedUserId ?? null, (cursor?.state as Record<string, unknown>) ?? {}, subject.country as string | undefined);
    const chosen = pick?.order.find((c) => c.openLeadCount < c.maxOpenLeads) ?? null;
    return {
      evaluated,
      rule: { id: rule.id, name: rule.name, strategy: rule.strategy, teamId: rule.teamId, conditions: describeGroup(rule.conditions as unknown as ConditionGroup) },
      rep: chosen ? { id: chosen.id, name: chosen.name, openLeadCount: chosen.openLeadCount, maxOpenLeads: chosen.maxOpenLeads } : null,
      offHours: offHours.map((r) => r.name),
      explanation: chosen && pick ? this.explain(rule, pick, chosen) : `Rule '${rule.name}' matched, but no rep is available → unassigned queue`,
    };
  }

  // ---------------------------------------------------------------------------------

  private async tryRoute(leadId: string, opts: RouteOptions, blocking: boolean): Promise<RouteResult | typeof LOCKED> {
    const now = opts.now ?? new Date();
    const mode = opts.mode ?? 'route';
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          const lead = await tx.lead.findUnique({ where: { id: leadId } });
          if (!lead) return { status: 'skipped', reason: 'Lead not found' };
          if (lead.status === 'CLOSED') return { status: 'skipped', reason: 'Lead is closed' };
          if (mode === 'route' && lead.ownerId) return { status: 'already_assigned', userId: lead.ownerId };
          if (mode === 'reassign' && !lead.ownerId) return { status: 'skipped', reason: 'Lead has no owner to reassign from' };

          const rules = await this.enabledRules(tx);
          const rule = rules.find((r) => evaluateGroup(r.conditions as unknown as ConditionGroup, this.subject(lead)));
          if (!rule) return this.markUnassigned(tx, lead, mode, 'No routing rule matched');

          // Lock the team's rotation cursor. SKIP LOCKED: never wait in line behind another worker.
          await tx.$executeRaw`INSERT INTO rotation_cursors (team_id, state, updated_at) VALUES (${rule.teamId}::uuid, '{}', now()) ON CONFLICT DO NOTHING`;
          const cursors = blocking
            ? await tx.$queryRaw<Array<{ last_assigned_user_id: string | null; state: Record<string, unknown> }>>`
                SELECT last_assigned_user_id, state FROM rotation_cursors WHERE team_id = ${rule.teamId}::uuid FOR UPDATE`
            : await tx.$queryRaw<Array<{ last_assigned_user_id: string | null; state: Record<string, unknown> }>>`
                SELECT last_assigned_user_id, state FROM rotation_cursors WHERE team_id = ${rule.teamId}::uuid FOR UPDATE SKIP LOCKED`;
          if (cursors.length === 0) return LOCKED;
          const cursor = cursors[0]!;

          const exclude = mode === 'reassign' && lead.ownerId ? [lead.ownerId] : [];
          const reps = await this.teamReps(tx, rule.teamId, exclude);
          const { eligible, offHours } = this.eligible(reps, now);
          const pick = this.pick(rule, eligible, cursor.last_assigned_user_id, cursor.state ?? {}, lead.country);

          // Reserve capacity on the first rep (in strategy order) who still has room.
          let chosen: Candidate | null = null;
          const atCapacity: string[] = [];
          for (const candidate of pick?.order ?? []) {
            const reserved = await tx.$executeRaw`
              UPDATE users SET open_lead_count = open_lead_count + 1
              WHERE id = ${candidate.id}::uuid AND active AND open_lead_count < max_open_leads`;
            if (reserved === 1) {
              chosen = candidate;
              break;
            }
            atCapacity.push(candidate.name);
          }

          if (!chosen) {
            const reason =
              reps.length === 0
                ? `${rule.name}: team has no active reps${exclude.length ? ' besides the current owner' : ''}`
                : eligible.length === 0
                  ? `${rule.name}: no rep within working hours (${offHours.map((r) => r.name).join(', ')} off shift)`
                  : `${rule.name}: all eligible reps are at capacity`;
            if (mode === 'reassign') return { status: 'no_alternative', reason };
            return this.markUnassigned(tx, lead, mode, reason, rule.id);
          }

          // Reassignment: release the previous owner inside the same transaction.
          if (mode === 'reassign') {
            await tx.assignment.updateMany({ where: { leadId: lead.id, active: true }, data: { active: false, endedAt: now } });
            await tx.$executeRaw`UPDATE users SET open_lead_count = open_lead_count - 1 WHERE id = ${lead.ownerId}::uuid AND open_lead_count > 0`;
          }

          // Claim the lead. The WHERE clause is the race guard: if another worker got here
          // first (or the owner changed under a reassignment), 0 rows → roll everything back.
          const claimed =
            mode === 'route'
              ? await tx.$executeRaw`
                  UPDATE leads SET owner_id = ${chosen.id}::uuid, status = 'ASSIGNED', assigned_at = ${now}, unassigned_reason = NULL, updated_at = now()
                  WHERE id = ${lead.id}::uuid AND owner_id IS NULL AND status IN ('NEW', 'UNASSIGNED')`
              : await tx.$executeRaw`
                  UPDATE leads SET owner_id = ${chosen.id}::uuid, assigned_at = ${now}, updated_at = now()
                  WHERE id = ${lead.id}::uuid AND owner_id = ${lead.ownerId}::uuid AND status = 'ASSIGNED'`;
          if (claimed !== 1) throw new LostRace();

          const explanation = `${opts.reasonPrefix ? `${opts.reasonPrefix} → ` : ''}${this.explain(rule, pick!, chosen, atCapacity)}`;
          const latencyMs = clampLatency(now.getTime() - lead.createdAt.getTime());
          const assignment = await tx.assignment.create({
            data: { leadId: lead.id, userId: chosen.id, ruleId: rule.id, teamId: rule.teamId, strategy: rule.strategy as Strategy, explanation, latencyMs, createdAt: now },
          });
          await tx.$executeRaw`
            UPDATE rotation_cursors SET last_assigned_user_id = ${chosen.id}::uuid, version = version + 1,
              state = ${JSON.stringify(pick!.state ?? cursor.state ?? {})}::jsonb, updated_at = now()
            WHERE team_id = ${rule.teamId}::uuid`;
          await tx.activity.create({
            data: {
              leadId: lead.id,
              actorId: opts.actorId ?? null,
              type: mode === 'route' ? 'ASSIGNED' : 'REASSIGNED',
              payload: { userId: chosen.id, repName: chosen.name, ruleId: rule.id, explanation, previousOwnerId: mode === 'reassign' ? lead.ownerId : undefined },
              createdAt: now,
            },
          });
          return { status: 'assigned', userId: chosen.id, userName: chosen.name, ruleId: rule.id, assignmentId: assignment.id, explanation, latencyMs };
        },
        { timeout: 15_000, maxWait: 10_000 },
      );
    } catch (err) {
      if (err instanceof LostRace) {
        const lead = await this.prisma.lead.findUnique({ where: { id: leadId }, select: { ownerId: true } });
        return { status: 'already_assigned', userId: lead?.ownerId ?? null };
      }
      // Backstop: the partial unique index rejected a second active assignment.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const lead = await this.prisma.lead.findUnique({ where: { id: leadId }, select: { ownerId: true } });
        return { status: 'already_assigned', userId: lead?.ownerId ?? null };
      }
      throw err;
    }
  }

  private async markUnassigned(tx: Tx, lead: Lead, mode: RouteMode, reason: string, ruleId?: string): Promise<RouteResult> {
    if (mode === 'reassign') return { status: 'no_alternative', reason };
    // Only log the activity when the lead enters the queue or the reason changes (the sweeper retries often).
    if (lead.status !== 'UNASSIGNED' || lead.unassignedReason !== reason) {
      await tx.lead.update({ where: { id: lead.id }, data: { status: 'UNASSIGNED', unassignedReason: reason } });
      await tx.activity.create({ data: { leadId: lead.id, type: 'UNASSIGNED', payload: { reason, ruleId } } });
    }
    return { status: 'unassigned', reason, ruleId };
  }

  private async afterCommit(leadId: string, result: RouteResult, opts: RouteOptions) {
    if (result.status === 'assigned') {
      this.logger.log({ correlationId: opts.correlationId, leadId, userId: result.userId, ruleId: result.ruleId, latencyMs: result.latencyMs }, 'Lead assigned');
      await this.events.publish('lead.assigned', leadId, { userId: result.userId, repName: result.userName, explanation: result.explanation });
      const lead = await this.prisma.lead.findUnique({ where: { id: leadId }, select: { tier: true } });
      if (lead?.tier === 'HOT') {
        const minutes = await this.slaMinutes();
        await this.queues.add(
          QUEUES.SLA,
          'sla-check',
          { leadId, assignmentId: result.assignmentId, correlationId: opts.correlationId },
          { jobId: `sla-${result.assignmentId}`, delay: minutes * 60_000, attempts: 3 },
        );
      }
    } else if (result.status === 'unassigned') {
      this.logger.warn({ correlationId: opts.correlationId, leadId, reason: result.reason }, 'Lead sent to the unassigned queue');
      await this.events.publish('lead.unassigned', leadId, { reason: result.reason });
    }
    if (result.status === 'assigned' || result.status === 'unassigned') {
      // Speed to lead: the follow-up starts right after the first routing decision (the
      // enrol job skips leads without consent or a phone number, and leads enrolled before).
      await this.queues.add(QUEUES.FOLLOWUP, 'enroll', { leadId, correlationId: opts.correlationId }, { jobId: `enroll-${leadId}`, attempts: 3 });
    }
  }

  async slaMinutes(): Promise<number> {
    const setting = await this.prisma.setting.findUnique({ where: { key: 'slaHotMinutes' } });
    const value = Number(setting?.value);
    return Number.isFinite(value) && value > 0 ? value : this.env.SLA_HOT_MINUTES;
  }

  private enabledRules(client: Tx | PrismaService = this.prisma): Promise<RoutingRule[]> {
    return client.routingRule.findMany({ where: { enabled: true }, orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }] });
  }

  private subject(lead: Lead): RuleSubject {
    return {
      country: lead.country,
      industry: lead.industry,
      sizeBand: lead.sizeBand,
      source: lead.source,
      tier: lead.tier,
      score: lead.score,
      domain: lead.domain,
      email: lead.email,
      companyName: lead.companyName,
      title: lead.title,
    };
  }

  private teamReps(client: Tx | PrismaService, teamId: string, exclude: string[]) {
    return client.$queryRaw<RepRow[]>`
      SELECT u.id, u.name, u.weight, u.open_lead_count, u.max_open_leads, u.timezone, u.work_start, u.work_end, u.work_days
      FROM users u JOIN team_members tm ON tm.user_id = u.id
      WHERE tm.team_id = ${teamId}::uuid AND u.active
        AND NOT (u.id = ANY(${exclude}::uuid[]))`;
  }

  private eligible(reps: RepRow[], now: Date) {
    const eligible: Candidate[] = [];
    const offHours: RepRow[] = [];
    for (const r of reps) {
      if (isWithinWorkingHours({ timezone: r.timezone, workStart: r.work_start, workEnd: r.work_end, workDays: r.work_days }, now)) {
        eligible.push({ id: r.id, name: r.name, weight: r.weight, openLeadCount: r.open_lead_count, maxOpenLeads: r.max_open_leads });
      } else offHours.push(r);
    }
    return { eligible, offHours };
  }

  private pick(rule: RoutingRule, eligible: Candidate[], last: string | null, state: Record<string, unknown>, country?: string | null): Pick | null {
    if (eligible.length === 0) return null;
    switch (rule.strategy) {
      case 'ROUND_ROBIN':
        return roundRobin(eligible, last);
      case 'WEIGHTED':
        return weighted(eligible, state);
      case 'LEAST_LOADED':
        return leastLoaded(eligible);
      case 'TERRITORY':
        return territory(eligible, (rule.territories as Record<string, string> | null) ?? {}, country, last);
    }
  }

  private explain(rule: RoutingRule, pick: Pick, chosen: Candidate, atCapacity: string[] = []) {
    const skipped = atCapacity.length ? ` (skipped ${atCapacity.join(', ')}: at capacity)` : '';
    return `Rule '${rule.name}' (${describeGroup(rule.conditions as unknown as ConditionGroup)}) → ${pick.reason(chosen)}${skipped}`;
  }
}
