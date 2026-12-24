/** Every BullMQ queue in the system, in pipeline order. */
export const QUEUES = {
  INTAKE: 'intake',
  ENRICH: 'enrich',
  SCORE: 'score',
  ROUTE: 'route',
  SLA: 'sla',
  IMPORT: 'import',
  CRM_SYNC: 'crm-sync',
  WEBHOOKS: 'webhooks',
  FOLLOWUP: 'followup',
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];
export const ALL_QUEUES = Object.values(QUEUES);

/** Data carried by pipeline jobs. `correlationId` follows a lead from intake to assignment. */
export interface PipelineJob {
  leadId: string;
  correlationId: string;
  intakeEventId?: string;
}
