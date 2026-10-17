import type { Stage } from '../shared';

export interface CrmContactInput {
  email: string;
  firstName?: string | null;
  lastName?: string | null;
  phone?: string | null;
  title?: string | null;
  company?: string | null;
  country?: string | null;
  stage: Stage;
  score?: number | null;
  tier?: string | null;
  ownerEmail?: string | null;
  /** Known external id from a previous push, if any. */
  externalId?: string | null;
}

export interface CrmContactChange {
  externalId: string;
  email: string;
  lifecycleStage: string | null;
  leadStatus: string | null;
  updatedAt: Date;
}

/** Two-way-lite CRM sync: push contacts, pull recently changed ones. */
export abstract class CrmSyncProvider {
  abstract readonly name: 'mock' | 'hubspot';
  abstract upsertContact(contact: CrmContactInput): Promise<{ externalId: string; created: boolean }>;
  abstract changedSince(since: Date, limit?: number): Promise<CrmContactChange[]>;
}
