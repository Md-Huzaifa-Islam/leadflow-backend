import { Module } from '@nestjs/common';
import { loggerModule } from './app.module';
import { ConfigModule } from './config/config.module';
import { LlmModule } from './llm/llm.module';
import { ScoringModule } from './scoring/scoring.module';
import { EventsModule } from './events/events.module';
import { EnrichProcessor } from './enrichment/enrich.processor';
import { ImportProcessor } from './intake/import.processor';
import { IntakeModule } from './intake/intake.module';
import { IntakeProcessor } from './intake/intake.processor';
import { PrismaModule } from './prisma/prisma.module';
import { QueuesModule } from './queues/queues.module';
import { RedisModule } from './redis/redis.module';
import { ScoreProcessor } from './scoring/score.processor';
import { PROCESSORS, type Processor } from './worker/processor';
import { WorkerService } from './worker/worker.service';

/** The background worker process: same codebase as the API, no HTTP server. */
@Module({
  imports: [ConfigModule, loggerModule('leadflow-worker'), PrismaModule, RedisModule, QueuesModule, EventsModule, IntakeModule, LlmModule, ScoringModule],
  providers: [
    {
      provide: PROCESSORS,
      inject: [IntakeProcessor, ImportProcessor, EnrichProcessor, ScoreProcessor],
      useFactory: (...processors: Processor[]) => processors,
    },
    WorkerService,
  ],
})
export class WorkerModule {}
