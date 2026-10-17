import { Module } from '@nestjs/common';
import { AssignmentService } from './assignment.service';
import { RouteProcessor } from './route.processor';
import { SlaProcessor } from './sla.processor';

@Module({
  providers: [AssignmentService, RouteProcessor, SlaProcessor],
  exports: [AssignmentService, RouteProcessor, SlaProcessor],
})
export class RoutingModule {}
