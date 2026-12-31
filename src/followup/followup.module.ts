import { Module } from '@nestjs/common';
import { LeadsModule } from '../leads/leads.module';
import { BookingService } from './booking.service';
import { FollowupComposer } from './composer';
import { FollowupSettingsController, LeadConversationController, ProviderWebhooksController, PublicBookingController, SequencesController } from './followup.controller';
import { FollowupProcessor } from './followup.processor';
import { FollowupService } from './followup.service';

@Module({
  imports: [LeadsModule],
  controllers: [LeadConversationController, SequencesController, FollowupSettingsController, PublicBookingController, ProviderWebhooksController],
  providers: [FollowupService, FollowupComposer, FollowupProcessor, BookingService],
  exports: [FollowupService, FollowupProcessor, BookingService],
})
export class FollowupModule {}
