import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma, type IntakeSource, type SourceType } from '@prisma/client';
import { AppException } from '../common/app-exception';
import { PrismaService } from '../prisma/prisma.service';
import { QUEUES } from '../queues/queue-names';
import { QueueService } from '../queues/queue.service';
import { ERROR_CODES, leadInputSchema, type MappableField } from '../shared';
import { mapPayload } from './field-mapping';

export interface IntakeAccepted {
  intakeEventId: string;
  correlationId: string;
  status: 'accepted';
  replayed?: boolean;
}

/**
 * The synchronous part of intake: validate, store the raw event, enqueue. Everything
 * else (dedup, enrichment, scoring, routing) happens in workers, so this stays fast.
 */
@Injectable()
export class IntakeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queues: QueueService,
  ) {}

  async findSource(key: string, types: SourceType[]): Promise<IntakeSource> {
    const source = await this.prisma.intakeSource.findUnique({ where: { key } });
    if (!source || !source.active || !types.includes(source.type)) throw AppException.notFound('Intake source');
    return source;
  }

  async accept(
    source: IntakeSource,
    payload: Record<string, unknown>,
    ctx: { ip: string; correlationId: string; idempotencyKey?: string },
  ): Promise<IntakeAccepted> {
    if (ctx.idempotencyKey) {
      const prior = await this.byIdempotencyKey(source.id, ctx.idempotencyKey);
      if (prior) return prior;
    }

    // Validate the mapped fields now so form users get immediate feedback, but keep the
    // raw payload either way: failed intakes are visible (and replayable) in /ops.
    const mapped = mapPayload(payload, source.fieldMap as Partial<Record<MappableField, string>>);
    const parsed = leadInputSchema.safeParse(mapped);

    let event;
    try {
      event = await this.prisma.intakeEvent.create({
        data: {
          sourceId: source.id,
          rawPayload: payload as Prisma.InputJsonValue,
          idempotencyKey: ctx.idempotencyKey,
          ip: ctx.ip,
          correlationId: ctx.correlationId,
          status: parsed.success ? 'RECEIVED' : 'FAILED',
          error: parsed.success ? null : parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        },
      });
    } catch (err) {
      // Two concurrent requests with the same Idempotency-Key: the loser returns the winner's result.
      if (ctx.idempotencyKey && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const prior = await this.byIdempotencyKey(source.id, ctx.idempotencyKey);
        if (prior) return prior;
      }
      throw err;
    }

    if (!parsed.success) {
      throw new AppException(ERROR_CODES.VALIDATION_FAILED, 'Lead could not be accepted', HttpStatus.UNPROCESSABLE_ENTITY, {
        intakeEventId: event.id,
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }

    await this.enqueue(event.id, ctx.correlationId);
    return { intakeEventId: event.id, correlationId: ctx.correlationId, status: 'accepted' };
  }

  /** jobId = event id, so a retried enqueue (or replay while queued) is a no-op. */
  enqueue(intakeEventId: string, correlationId: string, jobId = intakeEventId) {
    return this.queues.add(QUEUES.INTAKE, 'process', { intakeEventId, correlationId }, { jobId });
  }

  private async byIdempotencyKey(sourceId: string, key: string): Promise<IntakeAccepted | null> {
    const prior = await this.prisma.intakeEvent.findUnique({ where: { sourceId_idempotencyKey: { sourceId, idempotencyKey: key } } });
    return prior ? { intakeEventId: prior.id, correlationId: prior.correlationId, status: 'accepted', replayed: true } : null;
  }
}
