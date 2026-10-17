import { Module } from '@nestjs/common';
import { loggerModule } from './app.module';
import { ConfigModule } from './config/config.module';
import { PrismaModule } from './prisma/prisma.module';
import { QueuesModule } from './queues/queues.module';
import { RedisModule } from './redis/redis.module';
import { PROCESSORS } from './worker/processor';
import { WorkerService } from './worker/worker.service';

/** The background worker process: same codebase as the API, no HTTP server. */
@Module({
  imports: [ConfigModule, loggerModule('leadflow-worker'), PrismaModule, RedisModule, QueuesModule],
  providers: [{ provide: PROCESSORS, useValue: [] }, WorkerService],
})
export class WorkerModule {}
