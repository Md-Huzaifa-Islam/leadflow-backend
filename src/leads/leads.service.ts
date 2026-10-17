import { Injectable } from '@nestjs/common';
import { Prisma, type LeadStage } from '@prisma/client';
import { AppException } from '../common/app-exception';
import type { AuthUser } from '../common/request-context';
import { EventsService } from '../events/events.service';
import { PrismaService } from '../prisma/prisma.service';
import { QUEUES } from '../queues/queue-names';
import { QueueService } from '../queues/queue.service';
import { AssignmentService, type RouteResult } from '../routing/assignment.service';
import { CLOSED_STAGES, STAGES, type BulkAction, type LeadFilters, type LeadListQuery, type LeadPatch, type Stage } from '../shared';

export const LEAD_LIST_SELECT = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  title: true,
  companyName: true,
  domain: true,
  industry: true,
  sizeBand: true,
  country: true,
  source: true,
  status: true,
  stage: true,
  score: true,
  tier: true,
  scoreReasons: true,
  nextAction: true,
  unassignedReason: true,
  firstContactedAt: true,
  assignedAt: true,
  createdAt: true,
  updatedAt: true,
  owner: { select: { id: true, name: true } },
} satisfies Prisma.LeadSelect;

const ORDER: Record<LeadListQuery['sort'], Prisma.LeadOrderByWithRelationInput[]> = {
  createdAt: [{ createdAt: 'asc' }],
  '-createdAt': [{ createdAt: 'desc' }],
  score: [{ score: { sort: 'asc', nulls: 'first' } }, { createdAt: 'desc' }],
  '-score': [{ score: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
  updatedAt: [{ updatedAt: 'asc' }],
  '-updatedAt': [{ updatedAt: 'desc' }],
};

const isClosed = (stage: Stage) => CLOSED_STAGES.includes(stage);

/**
 * CRM operations on leads. Reps only ever see and change their own leads. Stage changes
 * keep the capacity counter exact: closing (WON/LOST) releases a slot, reopening takes one
 * back with the same conditional update the routing engine uses.
 */
@Injectable()
export class LeadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly assignments: AssignmentService,
    private readonly queues: QueueService,
    private readonly events: EventsService,
  ) {}

  where(filters: LeadFilters, user: AuthUser): Prisma.LeadWhereInput {
    const and: Prisma.LeadWhereInput[] = [];
    if (user.role === 'REP') and.push({ ownerId: user.id });
    if (filters.owner === 'me') and.push({ ownerId: user.id });
    else if (filters.owner === 'none') and.push({ ownerId: null });
    else if (filters.owner) and.push({ ownerId: filters.owner });
    if (filters.status?.length) and.push({ status: { in: filters.status } });
    if (filters.stage?.length) and.push({ stage: { in: filters.stage } });
    if (filters.tier?.length) and.push({ tier: { in: filters.tier } });
    if (filters.source) and.push({ source: filters.source });
    if (filters.from || filters.to) and.push({ createdAt: { gte: filters.from, lte: filters.to } });
    if (filters.q) {
      const q = filters.q;
      const words = q.split(/\s+/).filter(Boolean).slice(0, 4);
      and.push({
        OR: [
          { email: { contains: q, mode: 'insensitive' } },
          { companyName: { contains: q, mode: 'insensitive' } },
          { domain: { contains: q, mode: 'insensitive' } },
          // "ada love" matches first + last name
          { AND: words.map((w) => ({ OR: [{ firstName: { contains: w, mode: 'insensitive' as const } }, { lastName: { contains: w, mode: 'insensitive' as const } }] })) },
        ],
      });
    }
    return { AND: and };
  }

  async list(query: LeadListQuery, user: AuthUser) {
    const where = this.where(query, user);
    const [items, total] = await Promise.all([
      this.prisma.lead.findMany({ where, select: LEAD_LIST_SELECT, orderBy: ORDER[query.sort], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
      this.prisma.lead.count({ where }),
    ]);
    return { items, total, page: query.page, pageSize: query.pageSize };
  }

  /** The pipeline board: count and most recently updated leads per stage. */
  async pipeline(filters: LeadFilters, user: AuthUser, perStage = 50) {
    const where = this.where(filters, user);
    const stages = await Promise.all(
      STAGES.map(async (stage) => {
        const w = { AND: [where, { stage }] };
        const [count, leads] = await Promise.all([
          this.prisma.lead.count({ where: w }),
          this.prisma.lead.findMany({ where: w, select: LEAD_LIST_SELECT, orderBy: { updatedAt: 'desc' }, take: perStage }),
        ]);
        return { stage, count, leads };
      }),
    );
    return { stages };
  }

  async get(id: string, user: AuthUser) {
    const lead = await this.prisma.lead.findUnique({
      where: { id },
      include: {
        owner: { select: { id: true, name: true, email: true } },
        activities: { orderBy: { createdAt: 'desc' }, take: 200, include: { actor: { select: { id: true, name: true } } } },
        assignments: { orderBy: { createdAt: 'desc' }, include: { user: { select: { id: true, name: true } }, rule: { select: { id: true, name: true } } } },
        scoreAttempts: { orderBy: [{ createdAt: 'asc' }, { attempt: 'asc' }] },
        intakeEvents: { orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, status: true, createdAt: true, error: true, source: { select: { key: true, name: true } } } },
        crmSyncLogs: { orderBy: { createdAt: 'desc' }, take: 10 },
      },
    });
    if (!lead || !this.canSee(lead.ownerId, user)) throw AppException.notFound('Lead');
    return lead;
  }

  async patch(id: string, patch: LeadPatch, user: AuthUser) {
    const { stage, ...fields } = patch;
    const lead = await this.prisma.lead.findUnique({ where: { id }, select: { id: true, ownerId: true, stage: true } });
    if (!lead || !this.canSee(lead.ownerId, user)) throw AppException.notFound('Lead');
    if (Object.keys(fields).length) {
      await this.prisma.lead.update({ where: { id }, data: fields });
      await this.events.publish('lead.updated', id, { fields: Object.keys(fields) });
    }
    if (stage && stage !== lead.stage) await this.changeStage(id, stage, user);
    return this.prisma.lead.findUniqueOrThrow({ where: { id }, select: LEAD_LIST_SELECT });
  }

  /**
   * Moves a lead through the pipeline. Runs with the lead row locked so it serialises with
   * routing and reassignment; the capacity counter moves in the same transaction.
   */
  async changeStage(id: string, to: Stage, user: AuthUser | null, meta: { via?: 'crm' } = {}) {
    const now = new Date();
    const outcome = await this.prisma.$transaction(async (tx) => {
      const [lead] = await tx.$queryRaw<Array<{ id: string; owner_id: string | null; status: string; stage: LeadStage; first_contacted_at: Date | null }>>`
        SELECT id, owner_id, status, stage, first_contacted_at FROM leads WHERE id = ${id}::uuid FOR UPDATE`;
      if (!lead || (user && !this.canSee(lead.owner_id, user))) throw AppException.notFound('Lead');
      const from = lead.stage as Stage;
      if (from === to) return null;

      const data: Prisma.LeadUncheckedUpdateInput = { stage: to };
      let reroute = false;
      if (to !== 'NEW' && !lead.first_contacted_at) data.firstContactedAt = now;
      if (isClosed(to) && lead.status !== 'CLOSED') {
        data.status = 'CLOSED';
        data.closedAt = now;
        data.unassignedReason = null;
        if (lead.status === 'ASSIGNED' && lead.owner_id) {
          await tx.$executeRaw`UPDATE users SET open_lead_count = open_lead_count - 1 WHERE id = ${lead.owner_id}::uuid AND open_lead_count > 0`;
        }
      } else if (!isClosed(to) && lead.status === 'CLOSED') {
        data.closedAt = null;
        if (lead.owner_id) {
          const reserved = await tx.$executeRaw`
            UPDATE users SET open_lead_count = open_lead_count + 1
            WHERE id = ${lead.owner_id}::uuid AND active AND open_lead_count < max_open_leads`;
          if (reserved !== 1) throw AppException.conflict('The owner is at capacity or inactive; reassign the lead before reopening it');
          data.status = 'ASSIGNED';
        } else {
          data.status = 'UNASSIGNED';
          data.unassignedReason = 'Reopened';
          reroute = true;
        }
      }
      await tx.lead.update({ where: { id }, data });
      await tx.activity.create({ data: { leadId: id, actorId: user?.id ?? null, type: 'STAGE_CHANGED', payload: { from, to, ...meta }, createdAt: now } });
      return { from, to, reroute };
    });
    if (!outcome) return;
    await this.events.publish('lead.status_changed', id, { from: outcome.from, to: outcome.to, ...meta });
    if (outcome.reroute) await this.queues.add(QUEUES.ROUTE, 'route', { leadId: id, correlationId: `reopen-${id}` }, { jobId: `route-reopen-${id}-${now.getTime()}` });
  }

  async addActivity(id: string, input: { type: 'NOTE' | 'CALL' | 'EMAIL'; body: string }, user: AuthUser) {
    const lead = await this.prisma.lead.findUnique({ where: { id }, select: { ownerId: true, firstContactedAt: true } });
    if (!lead || !this.canSee(lead.ownerId, user)) throw AppException.notFound('Lead');
    const now = new Date();
    const [activity] = await this.prisma.$transaction([
      this.prisma.activity.create({ data: { leadId: id, actorId: user.id, type: input.type, payload: { body: input.body }, createdAt: now }, include: { actor: { select: { id: true, name: true } } } }),
      // A call or email is the first contact (speed-to-lead, HOT SLA); a note is not.
      ...(input.type !== 'NOTE' && !lead.firstContactedAt
        ? [this.prisma.lead.updateMany({ where: { id, firstContactedAt: null }, data: { firstContactedAt: now } })]
        : []),
    ]);
    await this.events.publish('lead.updated', id, { activity: input.type });
    return activity;
  }

  /** `userId` → that rep; otherwise the routing rules choose (excluding the current owner). */
  async reassign(id: string, userId: string | undefined, actor: AuthUser): Promise<RouteResult> {
    const lead = await this.prisma.lead.findUnique({ where: { id }, select: { ownerId: true, status: true } });
    if (!lead) throw AppException.notFound('Lead');
    if (lead.status === 'CLOSED') throw AppException.conflict('Closed leads cannot be reassigned');
    if (userId) {
      const me = await this.prisma.user.findUnique({ where: { id: actor.id }, select: { name: true } });
      return this.assignments.assignTo(id, userId, { actorId: actor.id, actorName: me?.name });
    }
    return lead.ownerId
      ? this.assignments.route(id, { mode: 'reassign', actorId: actor.id, reasonPrefix: 'Reassigned on request' })
      : this.assignments.route(id, { actorId: actor.id });
  }

  async rescore(id: string, user: AuthUser) {
    const lead = await this.prisma.lead.findUnique({ where: { id }, select: { ownerId: true, correlationId: true } });
    if (!lead || !this.canSee(lead.ownerId, user)) throw AppException.notFound('Lead');
    const job = await this.queues.add(QUEUES.SCORE, 'score', { leadId: id, correlationId: lead.correlationId ?? id, rescore: true }, { jobId: `rescore-${id}-${Date.now()}` });
    return { queued: true, jobId: job.id };
  }

  async bulk(action: BulkAction, user: AuthUser) {
    const results: Array<{ id: string; ok: boolean; status?: string; error?: string }> = [];
    if (action.action === 'reassign' && user.role === 'REP') throw AppException.forbidden('Only managers can reassign leads');
    for (const id of new Set(action.ids)) {
      try {
        if (action.action === 'stage') {
          await this.changeStage(id, action.stage!, user);
          results.push({ id, ok: true });
        } else {
          const r = await this.reassign(id, action.userId, user);
          results.push({ id, ok: r.status === 'assigned' || r.status === 'already_assigned', status: r.status, error: 'reason' in r ? r.reason : undefined });
        }
      } catch (err) {
        results.push({ id, ok: false, error: (err as Error).message });
      }
    }
    return { total: results.length, succeeded: results.filter((r) => r.ok).length, results };
  }

  private canSee(ownerId: string | null, user: AuthUser) {
    return user.role !== 'REP' || ownerId === user.id;
  }
}
