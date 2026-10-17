import { Module } from '@nestjs/common';
import { DedupService } from './dedup.service';
import { ImportProcessor } from './import.processor';
import { ImportsController } from './imports.controller';
import { IntakeController } from './intake.controller';
import { IntakeProcessor } from './intake.processor';
import { IntakeService } from './intake.service';
import { IntakeRateLimiter } from './rate-limiter';

@Module({
  controllers: [IntakeController, ImportsController],
  providers: [IntakeService, DedupService, IntakeRateLimiter, IntakeProcessor, ImportProcessor],
  exports: [IntakeService, DedupService, IntakeProcessor, ImportProcessor],
})
export class IntakeModule {}
