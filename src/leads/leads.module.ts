import { Module } from '@nestjs/common';
import { RoutingModule } from '../routing/routing.module';
import { LeadsController, SavedViewsController } from './leads.controller';
import { LeadsService } from './leads.service';

@Module({
  imports: [RoutingModule],
  controllers: [LeadsController, SavedViewsController],
  providers: [LeadsService],
  exports: [LeadsService],
})
export class LeadsModule {}
