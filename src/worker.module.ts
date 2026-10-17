import { Module } from '@nestjs/common';
import { loggerModule } from './app.module';
import { ConfigModule } from './config/config.module';
import { EventsModule } from './events/events.module';
import { ImportProcessor } from './intake/import.processor';
import { IntakeModule } from './intake/intake.module';
import { IntakeProcessor } from './intake/intake.processor';
import { PrismaModule } from './prisma/prisma.module';
import { QueuesModule } from './queues/queues.module';
import { RedisModule } from './redis/redis.module';
import { PROCESSORS, type Processor } from './worker/processor';
import { WorkerService } from './worker/worker.service';

/** The background worker process: same codebase as the API, no HTTP server. */
@Module({
  imports: [ConfigModule, loggerModule('leadflow-worker'), PrismaModule, RedisModule, QueuesModule, EventsModule, IntakeModule],
  providers: [
    {
      provide: PROCESSORS,
      inject: [IntakeProcessor, ImportProcessor],
      useFactory: (...processors: Processor[]) => processors,
    },
    WorkerService,
  ],
})
export class WorkerModule {}
