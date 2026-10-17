import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { AppException } from '../common/app-exception';
import { Roles } from '../common/decorators';
import { IntakeService } from '../intake/intake.service';
import { PrismaService } from '../prisma/prisma.service';
import { ALL_QUEUES, type QueueName } from '../queues/queue-names';
import { QueueService } from '../queues/queue.service';
import { RedisService } from '../redis/redis.service';

const queueSchema = z.enum(ALL_QUEUES as [QueueName, ...QueueName[]]);
class RetryDto extends createZodDto(z.object({ queue: queueSchema })) {}
class FailedQueryDto extends createZodDto(z.object({ queue: queueSchema.optional(), limit: z.coerce.number().int().min(1).max(200).default(50) })) {}
class EventsQueryDto extends createZodDto(z.object({ status: z.enum(['RECEIVED', 'PROCESSED', 'DUPLICATE', 'FAILED']).optional() })) {}

@ApiTags('ops')
@Roles('ADMIN', 'MANAGER')
@Controller('ops')
export class OpsController {
  constructor(
    private readonly queues: QueueService,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly intake: IntakeService,
  ) {}

  @Get('queues')
  @ApiOperation({ summary: 'BullMQ counts per queue and live worker processes.' })
  async queueStats() {
    const queues = await Promise.all(
      ALL_QUEUES.map(async (name) => ({ name, counts: await this.queues.get(name).getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed', 'paused') })),
    );
    const workers: string[] = [];
    let cursor = '0';
    do {
      const [next, keys] = await this.redis.client.scan(cursor, 'MATCH', this.redis.key('worker', '*'), 'COUNT', 100);
      cursor = next;
      workers.push(...keys.map((k) => k.slice(this.redis.key('worker', '').length)));
    } while (cursor !== '0');
    return { queues, workers: workers.sort() };
  }

  @Get('jobs/failed')
  @ApiOperation({ summary: 'Failed (poison) jobs with their error, newest first.' })
  async failed(@Query() q: FailedQueryDto) {
    const names = q.queue ? [q.queue] : ALL_QUEUES;
    const jobs = (
      await Promise.all(
        names.map(async (name) =>
          (await this.queues.get(name).getFailed(0, q.limit - 1)).map((j) => ({
            id: j.id,
            queue: name,
            name: j.name,
            data: j.data as unknown,
            failedReason: j.failedReason,
            stack: j.stacktrace?.[0]?.split('\n').slice(0, 6).join('\n') ?? null,
            attemptsMade: j.attemptsMade,
            createdAt: new Date(j.timestamp).toISOString(),
            failedAt: j.finishedOn ? new Date(j.finishedOn).toISOString() : null,
          })),
        ),
      )
    ).flat();
    return jobs.sort((a, b) => (b.failedAt ?? '').localeCompare(a.failedAt ?? '')).slice(0, q.limit);
  }

  @Post('jobs/:id/retry')
  @HttpCode(200)
  @ApiOperation({ summary: 'Moves a failed job back to waiting (attempts reset).' })
  async retry(@Param('id') id: string, @Body() body: RetryDto) {
    const job = await this.queues.get(body.queue).getJob(id);
    if (!job) throw AppException.notFound('Job');
    if (!(await job.isFailed())) throw AppException.conflict('Only failed jobs can be retried');
    await job.retry('failed', { resetAttemptsMade: true, resetAttemptsStarted: true });
    return { id, queue: body.queue, state: await job.getState() };
  }

  @Get('intake-events')
  @ApiOperation({ summary: 'Last 50 raw intake events.' })
  intakeEvents(@Query() q: EventsQueryDto) {
    return this.prisma.intakeEvent.findMany({
      where: q.status ? { status: q.status } : undefined,
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: { source: { select: { key: true, name: true, type: true } }, lead: { select: { id: true, email: true } } },
    });
  }

  @Post('intake-events/:id/replay')
  @HttpCode(202)
  @ApiOperation({ summary: 'Re-runs an intake event through the pipeline with the source’s current field map.' })
  async replay(@Param('id', ParseUUIDPipe) id: string) {
    const event = await this.prisma.intakeEvent.findUnique({ where: { id } });
    if (!event) throw AppException.notFound('Intake event');
    // Cleared so the processor treats it as new; dedup merges it if the lead already exists.
    await this.prisma.intakeEvent.update({ where: { id }, data: { status: 'RECEIVED', error: null, leadId: null, processedAt: null } });
    const job = await this.intake.enqueue(id, event.correlationId, `replay-${id}-${Date.now()}`);
    return { intakeEventId: id, jobId: job.id, status: 'queued' };
  }
}
