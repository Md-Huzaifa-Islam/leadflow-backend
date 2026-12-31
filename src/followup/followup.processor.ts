import { Injectable } from '@nestjs/common';
import type { Job } from 'bullmq';
import { QUEUES } from '../queues/queue-names';
import type { Processor } from '../worker/processor';
import { FollowupService, type StepJob } from './followup.service';

/** `enroll` after routing, `step` for each scheduled message, `classify` for each reply. */
@Injectable()
export class FollowupProcessor implements Processor {
  readonly queue = QUEUES.FOLLOWUP;

  constructor(private readonly followup: FollowupService) {}

  async process(job: Job) {
    switch (job.name) {
      case 'enroll':
        return this.followup.enroll((job.data as { leadId: string }).leadId);
      case 'step':
        try {
          return await this.followup.runStep(job.data as StepJob);
        } catch (err) {
          // Out of retries: end the enrolment so it doesn't look active forever.
          if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) await this.followup.giveUp(job.data as StepJob, (err as Error).message);
          throw err;
        }
      case 'classify':
        return this.followup.classify((job.data as { messageId: string }).messageId);
      default:
        return undefined;
    }
  }
}
