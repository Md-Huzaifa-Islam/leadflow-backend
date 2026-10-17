import { Module } from '@nestjs/common';
import { ENV, type Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { QueueService } from '../queues/queue.service';
import { WebhookDeliveryService } from './webhook-delivery.service';
import { WebhookProcessor } from './webhook.processor';
import { WebhooksController } from './webhooks.controller';

@Module({
  controllers: [WebhooksController],
  providers: [
    {
      provide: WebhookDeliveryService,
      inject: [PrismaService, QueueService, ENV],
      useFactory: (prisma: PrismaService, queues: QueueService, env: Env) => new WebhookDeliveryService(prisma, queues, env),
    },
    WebhookProcessor,
  ],
  exports: [WebhookDeliveryService, WebhookProcessor],
})
export class WebhooksModule {}
