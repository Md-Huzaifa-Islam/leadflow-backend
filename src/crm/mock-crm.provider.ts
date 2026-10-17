import { PrismaService } from '../prisma/prisma.service';
import { STAGE_TO_CRM } from '../shared';
import { CrmSyncProvider, type CrmContactChange, type CrmContactInput } from './crm-sync.provider';

/**
 * Stands in for HubSpot: contacts live in `mock_crm_contacts` and can be edited on the
 * /mock-hubspot page, which is how the pull direction is demonstrated without an account.
 */
export class MockCrmProvider extends CrmSyncProvider {
  readonly name = 'mock' as const;

  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async upsertContact(c: CrmContactInput) {
    const crm = STAGE_TO_CRM[c.stage];
    const data = {
      firstName: c.firstName ?? null,
      lastName: c.lastName ?? null,
      company: c.company ?? null,
      lifecycleStage: crm.lifecycleStage,
      leadStatus: crm.leadStatus,
      ownerEmail: c.ownerEmail ?? null,
      leadScore: c.score ?? null,
    };
    const existing = await this.prisma.mockCrmContact.findUnique({ where: { email: c.email }, select: { id: true } });
    const contact = await this.prisma.mockCrmContact.upsert({ where: { email: c.email }, create: { email: c.email, ...data }, update: data });
    return { externalId: contact.id, created: !existing };
  }

  async changedSince(since: Date, limit = 500): Promise<CrmContactChange[]> {
    const rows = await this.prisma.mockCrmContact.findMany({ where: { updatedAt: { gt: since } }, orderBy: { updatedAt: 'asc' }, take: limit });
    return rows.map((r) => ({ externalId: r.id, email: r.email, lifecycleStage: r.lifecycleStage, leadStatus: r.leadStatus, updatedAt: r.updatedAt }));
  }
}
