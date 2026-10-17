import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { Subject } from 'rxjs';
import type { LeadEvent } from '../events/events.service';
import { EventsService } from '../events/events.service';
import { RedisService } from '../redis/redis.service';

/**
 * One Redis subscription per API process, fanned out to every connected SSE client.
 * Workers and other API replicas publish on the same channel (see EventsService).
 */
@Injectable()
export class StreamService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StreamService.name);
  private subscriber?: Redis;
  readonly events$ = new Subject<LeadEvent>();

  constructor(
    private readonly redis: RedisService,
    private readonly events: EventsService,
  ) {}

  async onModuleInit() {
    this.subscriber = this.redis.create('sse-subscriber');
    this.subscriber.on('message', (_channel: string, message: string) => {
      try {
        this.events$.next(JSON.parse(message) as LeadEvent);
      } catch {
        this.logger.warn('Ignored a malformed event');
      }
    });
    await this.subscriber.subscribe(this.events.channel);
  }

  async onModuleDestroy() {
    this.events$.complete();
    await this.subscriber?.unsubscribe().catch(() => undefined);
  }
}
