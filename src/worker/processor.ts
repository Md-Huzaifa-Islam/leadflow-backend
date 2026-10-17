import type { Job } from 'bullmq';
import type { QueueName } from '../queues/queue-names';

/** A unit of background work bound to one queue. Registered with `PROCESSORS`. */
export interface Processor<T = unknown> {
  readonly queue: QueueName;
  /** Overrides WORKER_CONCURRENCY for this queue. */
  readonly concurrency?: number;
  process(job: Job<T>): Promise<unknown>;
}

export const PROCESSORS = Symbol('PROCESSORS');
