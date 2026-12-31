import { randomUUID } from 'node:crypto';
import { Module, RequestMethod } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_PIPE } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';
import { ZodValidationPipe } from 'nestjs-zod';
import { AnalyticsModule } from './analytics/analytics.module';
import { AuthModule } from './auth/auth.module';
import { CrmModule } from './crm/crm.module';
import { HttpExceptionFilter } from './common/http-exception.filter';
import { ConfigModule } from './config/config.module';
import { LlmModule } from './llm/llm.module';
import { RoutingModule } from './routing/routing.module';
import { ScoringModule } from './scoring/scoring.module';
import { env } from './config/env';
import { EventsModule } from './events/events.module';
import { FollowupModule } from './followup/followup.module';
import { MessagingModule } from './messaging/messaging.module';
import { HealthController } from './health/health.controller';
import { IntakeModule } from './intake/intake.module';
import { LeadsModule } from './leads/leads.module';
import { OpsModule } from './ops/ops.module';
import { SettingsModule } from './settings/settings.module';
import { StreamModule } from './stream/stream.module';
import { WebhooksModule } from './webhooks/webhooks.module';
import { PrismaModule } from './prisma/prisma.module';
import { QueuesModule } from './queues/queues.module';
import { RedisModule } from './redis/redis.module';

export const loggerModule = (service: string) =>
  LoggerModule.forRoot({
    forRoutes: [{ path: '{*path}', method: RequestMethod.ALL }],
    pinoHttp: {
      level: env().LOG_LEVEL,
      // The correlation id follows a lead from intake through enrichment, scoring and assignment.
      genReqId: (req, res) => {
        const incoming = req.headers['x-correlation-id'] ?? req.headers['x-request-id'];
        const id = typeof incoming === 'string' && incoming.length <= 128 ? incoming : randomUUID();
        res.setHeader('x-correlation-id', id);
        return id;
      },
      customProps: () => ({ service }),
      redact: { paths: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]', '*.password'], censor: '[redacted]' },
      autoLogging: { ignore: (req) => req.url?.startsWith('/api/v1/health') ?? false },
      transport: env().NODE_ENV === 'development' ? { target: 'pino-pretty', options: { singleLine: true } } : undefined,
    },
  });

@Module({
  imports: [
    ConfigModule,
    loggerModule('leadflow-api'),
    ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 1_200 }]),
    PrismaModule,
    RedisModule,
    QueuesModule,
    EventsModule,
    AuthModule,
    IntakeModule,
    LlmModule,
    ScoringModule,
    RoutingModule,
    LeadsModule,
    SettingsModule,
    AnalyticsModule,
    OpsModule,
    StreamModule,
    CrmModule,
    WebhooksModule,
    MessagingModule,
    FollowupModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_PIPE, useClass: ZodValidationPipe },
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule {}
