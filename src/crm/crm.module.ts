import { Module } from '@nestjs/common';
import { ENV, type Env } from '../config/env';
import { LeadsModule } from '../leads/leads.module';
import { PrismaService } from '../prisma/prisma.service';
import { CrmSyncProcessor } from './crm-sync.processor';
import { CrmSyncProvider } from './crm-sync.provider';
import { CrmSyncService } from './crm-sync.service';
import { CrmController } from './crm.controller';
import { HubSpotProvider } from './hubspot.provider';
import { MockCrmProvider } from './mock-crm.provider';

@Module({
  imports: [LeadsModule],
  controllers: [CrmController],
  providers: [
    CrmSyncService,
    CrmSyncProcessor,
    {
      provide: CrmSyncProvider,
      inject: [ENV, PrismaService],
      useFactory: (env: Env, prisma: PrismaService) => (env.crmProvider === 'hubspot' ? new HubSpotProvider(env) : new MockCrmProvider(prisma)),
    },
  ],
  exports: [CrmSyncService, CrmSyncProcessor],
})
export class CrmModule {}
