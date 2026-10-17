import { Module } from '@nestjs/common';
import { AssignmentService } from './assignment.service';
import { RouteProcessor } from './route.processor';
import { RoutingRulesController } from './routing-rules.controller';
import { SlaProcessor } from './sla.processor';

@Module({
  controllers: [RoutingRulesController],
  providers: [AssignmentService, RouteProcessor, SlaProcessor],
  exports: [AssignmentService, RouteProcessor, SlaProcessor],
})
export class RoutingModule {}
