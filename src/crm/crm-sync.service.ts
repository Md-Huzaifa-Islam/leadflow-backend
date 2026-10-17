import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ENV, type Env } from '../config/env';
import { LeadsService } from '../leads/leads.service';
import { PrismaService } from '../prisma/prisma.service';
import { crmToStage, normalizeEmail, type Stage } from '../shared';
import { CrmSyncProvider } from './crm-sync.provider';

export const LAST_PULL_KEY = 'crmLastPullAt';

/** Push = LeadFlow → CRM contact upsert. Pull = CRM stage changes → lead stage. Every call is logged. */
@Injectable()
export class CrmSyncService {
  private readonly logger = new Logger(CrmSyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly provider: CrmSyncProvider,
    private readonly leads: LeadsService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  get providerName() {
    return this.provider.name;
  }

  async push(leadId: string) {
    const lead = await this.prisma.lead.findUnique({ where: { id: leadId }, include: { owner: { select: { email: true } } } });
    if (!lead) return { skipped: 'lead not found' };
    const snapshot = lead.updatedAt.toISOString();
    const last = await this.prisma.crmSyncLog.findFirst({ where: { leadId, direction: 'PUSH', status: 'SUCCESS' }, orderBy: { createdAt: 'desc' }, select: { detail: true } });
    if ((last?.detail as { leadUpdatedAt?: string } | null)?.leadUpdatedAt === snapshot) return { skipped: 'already up to date' };
    try {
      const { externalId, created } = await this.provider.upsertContact({
        email: lead.email,
        firstName: lead.firstName,
        lastName: lead.lastName,
        phone: lead.phone,
        title: lead.title,
        company: lead.companyName,
        country: lead.country,
        stage: lead.stage,
        score: lead.score,
        tier: lead.tier,
        ownerEmail: lead.owner?.email,
        externalId: lead.crmExternalId,
      });
      await this.prisma.$transaction([
        // Raw update: storing the external id must not bump updated_at (that would make the snapshot look stale).
        this.prisma.$executeRaw`UPDATE leads SET crm_external_id = ${externalId} WHERE id = ${lead.id}::uuid`,
        this.prisma.crmSyncLog.create({ data: { leadId, direction: 'PUSH', provider: this.provider.name, status: 'SUCCESS', externalId, detail: { stage: lead.stage, created, leadUpdatedAt: snapshot } } }),
        ...(lead.crmExternalId ? [] : [this.prisma.activity.create({ data: { leadId, type: 'CRM_SYNCED', payload: { provider: this.provider.name, externalId } } })]),
      ]);
      return { externalId, created };
    } catch (err) {
      await this.prisma.crmSyncLog.create({ data: { leadId, direction: 'PUSH', provider: this.provider.name, status: 'FAILED', error: (err as Error).message.slice(0, 1000) } });
      throw err;
    }
  }

  /** Applies stage changes made in the CRM since the last pull. */
  async pull(now = new Date()) {
    const last = await this.prisma.setting.findUnique({ where: { key: LAST_PULL_KEY } });
    const since = last ? new Date(String(last.value)) : new Date(now.getTime() - this.env.CRM_PULL_INTERVAL_MINUTES * 60_000);
    let changes;
    try {
      changes = await this.provider.changedSince(since);
    } catch (err) {
      await this.prisma.crmSyncLog.create({ data: { direction: 'PULL', provider: this.provider.name, status: 'FAILED', error: (err as Error).message.slice(0, 1000) } });
      throw err;
    }

    const applied: Array<{ leadId: string; from: Stage; to: Stage }> = [];
    for (const c of changes) {
      const to = crmToStage(c.lifecycleStage, c.leadStatus);
      if (!to) continue;
      const lead = await this.prisma.lead.findFirst({
        where: { OR: [{ crmExternalId: c.externalId }, { emailNormalized: normalizeEmail(c.email) }] },
        select: { id: true, stage: true },
      });
      if (!lead || lead.stage === to) continue;
      try {
        await this.leads.changeStage(lead.id, to, null, { via: 'crm' });
        applied.push({ leadId: lead.id, from: lead.stage, to });
        await this.prisma.crmSyncLog.create({ data: { leadId: lead.id, direction: 'PULL', provider: this.provider.name, status: 'SUCCESS', externalId: c.externalId, detail: { from: lead.stage, to } } });
      } catch (err) {
        await this.prisma.crmSyncLog.create({ data: { leadId: lead.id, direction: 'PULL', provider: this.provider.name, status: 'FAILED', externalId: c.externalId, error: (err as Error).message.slice(0, 1000), detail: { to } } });
      }
    }
    // Advance the watermark to the newest change seen (CRM clock), or keep it when nothing changed.
    const newest = changes.reduce((max, c) => (c.updatedAt > max ? c.updatedAt : max), since);
    await this.prisma.setting.upsert({
      where: { key: LAST_PULL_KEY },
      create: { key: LAST_PULL_KEY, value: newest.toISOString() as Prisma.InputJsonValue },
      update: { value: newest.toISOString() as Prisma.InputJsonValue },
    });
    if (applied.length) this.logger.log({ applied: applied.length, checked: changes.length }, 'Applied CRM stage changes');
    return { checked: changes.length, applied };
  }
}
