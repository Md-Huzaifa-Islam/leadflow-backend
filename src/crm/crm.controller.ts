import { Body, Controller, Get, HttpCode, Inject, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { AppException } from '../common/app-exception';
import { Roles } from '../common/decorators';
import { ENV, type Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { QUEUES } from '../queues/queue-names';
import { QueueService } from '../queues/queue.service';
import { LAST_PULL_KEY } from './crm-sync.service';

class LogsQueryDto extends createZodDto(z.object({ leadId: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(200).default(50) })) {}
class ContactsQueryDto extends createZodDto(z.object({ q: z.string().trim().max(200).optional() })) {}
class ContactPatchDto extends createZodDto(
  z.object({
    lifecycleStage: z.enum(['subscriber', 'lead', 'marketingqualifiedlead', 'salesqualifiedlead', 'opportunity', 'customer', 'evangelist', 'other']).optional(),
    leadStatus: z.enum(['NEW', 'OPEN', 'IN_PROGRESS', 'OPEN_DEAL', 'UNQUALIFIED', 'ATTEMPTED_TO_CONTACT', 'CONNECTED', 'BAD_TIMING']).nullable().optional(),
  }),
) {}

@ApiTags('crm')
@Roles('ADMIN', 'MANAGER')
@Controller()
export class CrmController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queues: QueueService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Get('crm/status')
  async status() {
    const [last, failures, pushed] = await Promise.all([
      this.prisma.setting.findUnique({ where: { key: LAST_PULL_KEY } }),
      this.prisma.crmSyncLog.count({ where: { status: 'FAILED', createdAt: { gt: new Date(Date.now() - 24 * 3600_000) } } }),
      this.prisma.lead.count({ where: { crmExternalId: { not: null } } }),
    ]);
    return { provider: this.env.crmProvider, enabled: this.env.CRM_SYNC_ENABLED, pullIntervalMinutes: this.env.CRM_PULL_INTERVAL_MINUTES, lastPullAt: last?.value ?? null, failuresLast24h: failures, syncedLeads: pushed };
  }

  @Get('crm/sync-logs')
  logs(@Query() q: LogsQueryDto) {
    return this.prisma.crmSyncLog.findMany({
      where: q.leadId ? { leadId: q.leadId } : undefined,
      orderBy: { createdAt: 'desc' },
      take: q.limit,
      include: { lead: { select: { id: true, email: true } } },
    });
  }

  @Post('crm/pull')
  @Roles('ADMIN')
  @HttpCode(202)
  @ApiOperation({ summary: 'Runs a CRM pull now instead of waiting for the schedule.' })
  async pull() {
    const job = await this.queues.add(QUEUES.CRM_SYNC, 'pull', {}, { attempts: 1 });
    return { queued: true, jobId: job.id };
  }

  @Post('crm/push/:leadId')
  @HttpCode(202)
  async push(@Param('leadId', ParseUUIDPipe) leadId: string) {
    const job = await this.queues.add(QUEUES.CRM_SYNC, 'push', { leadId });
    return { queued: true, jobId: job.id };
  }

  // ---------- the fake "HubSpot" behind the mock provider (/mock-hubspot page) ----------

  @Get('mock-crm/contacts')
  contacts(@Query() q: ContactsQueryDto) {
    this.mockOnly();
    return this.prisma.mockCrmContact.findMany({
      where: q.q ? { OR: [{ email: { contains: q.q, mode: 'insensitive' } }, { company: { contains: q.q, mode: 'insensitive' } }] } : undefined,
      orderBy: { updatedAt: 'desc' },
      take: 200,
    });
  }

  @Patch('mock-crm/contacts/:id')
  @ApiOperation({ summary: 'Edit a contact "in HubSpot" (mock). The next pull applies the stage to the lead.' })
  updateContact(@Param('id', ParseUUIDPipe) id: string, @Body() body: ContactPatchDto) {
    this.mockOnly();
    return this.prisma.mockCrmContact.update({ where: { id }, data: body });
  }

  private mockOnly() {
    if (this.env.crmProvider !== 'mock') throw AppException.notFound('Mock CRM (a real CRM provider is configured)');
  }
}
