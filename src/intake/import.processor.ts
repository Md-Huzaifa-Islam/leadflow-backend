import { Injectable } from '@nestjs/common';
import type { Job } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { QUEUES } from '../queues/queue-names';
import { QueueService } from '../queues/queue.service';
import { leadInputSchema, type MappableField } from '../shared';
import type { Processor } from '../worker/processor';
import { parseCsv } from './csv';

/**
 * Validates every CSV row, records per-row errors, and feeds valid rows through the
 * normal intake pipeline (raw IntakeEvent + intake job), so imported leads get the same
 * dedup, enrichment, scoring and routing as any other lead.
 */
@Injectable()
export class ImportProcessor implements Processor<{ importId: string }> {
  readonly queue = QUEUES.IMPORT;
  readonly concurrency = 2;

  constructor(
    private readonly prisma: PrismaService,
    private readonly queues: QueueService,
  ) {}

  async process(job: Job<{ importId: string }>) {
    const record = await this.prisma.csvImport.findUniqueOrThrow({ where: { id: job.data.importId } });
    if (record.status === 'COMPLETED') return { skipped: true };
    await this.prisma.csvImport.update({ where: { id: record.id }, data: { status: 'RUNNING' } });
    try {
      if (!record.content) throw new Error('Uploaded file is missing');
      const { rows } = parseCsv(Buffer.from(record.content));
      const mapping = record.mapping as Partial<Record<MappableField, string>>;
      const errors: Array<{ row: number; error: string }> = [];
      const events: Array<{ id: string; correlationId: string; payload: Record<string, string> }> = [];

      rows.forEach((row, i) => {
        const mapped = Object.fromEntries(Object.entries(mapping).map(([field, column]) => [field, row[column] ?? '']));
        const parsed = leadInputSchema.safeParse(mapped);
        // Row numbers are 1-based and skip the header, matching what users see in a spreadsheet.
        if (!parsed.success) errors.push({ row: i + 2, error: parsed.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; ') });
        else events.push({ id: randomUUID(), correlationId: randomUUID(), payload: row });
      });

      // Mapping is stored on the event via an explicit field map so replays behave the same.
      await this.prisma.intakeEvent.createMany({
        data: events.map((e) => ({
          id: e.id,
          sourceId: record.sourceId,
          rawPayload: Object.fromEntries(Object.entries(mapping).map(([field, column]) => [field, e.payload[column!] ?? ''])),
          correlationId: e.correlationId,
          idempotencyKey: `import:${record.id}:${e.id}`,
        })),
      });
      await this.queues.get(QUEUES.INTAKE).addBulk(
        events.map((e) => ({ name: 'process', data: { intakeEventId: e.id, correlationId: e.correlationId }, opts: { jobId: e.id } })),
      );
      await this.prisma.csvImport.update({
        where: { id: record.id },
        data: { status: 'COMPLETED', succeeded: events.length, failed: errors.length, errors: errors.slice(0, 500), finishedAt: new Date(), content: null },
      });
      return { succeeded: events.length, failed: errors.length };
    } catch (err) {
      await this.prisma.csvImport.update({ where: { id: record.id }, data: { status: 'FAILED', errors: [{ row: 0, error: (err as Error).message }], finishedAt: new Date() } });
      throw err;
    }
  }
}
