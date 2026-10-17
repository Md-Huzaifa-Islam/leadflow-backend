import { Controller, MessageEvent, Sse } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { interval, map, merge, Observable } from 'rxjs';
import { StreamService } from './stream.service';

export const HEARTBEAT_MS = 25_000;

@ApiTags('live')
@SkipThrottle()
@Controller('stream')
export class StreamController {
  constructor(private readonly stream: StreamService) {}

  /**
   * Server-Sent Events: `lead.created`, `lead.updated`, `lead.assigned`, `lead.unassigned`,
   * `lead.status_changed`, `lead.sla_breached`. Events carry ids and display fields only;
   * clients refetch what they show, so reps never receive data their queries would hide.
   */
  @Sse()
  @ApiOperation({ summary: 'Live lead events (SSE). Authenticated with the session cookie.' })
  events(): Observable<MessageEvent> {
    return merge(
      this.stream.events$.pipe(map((e): MessageEvent => ({ type: e.type, data: e }))),
      interval(HEARTBEAT_MS).pipe(map((): MessageEvent => ({ type: 'ping', data: { at: new Date().toISOString() } }))),
    );
  }
}
