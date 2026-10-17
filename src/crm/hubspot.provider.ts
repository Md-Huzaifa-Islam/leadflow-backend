import type { Env } from '../config/env';
import { STAGE_TO_CRM } from '../shared';
import { CrmSyncProvider, type CrmContactChange, type CrmContactInput } from './crm-sync.provider';

const BASE = 'https://api.hubapi.com';

/**
 * HubSpot CRM v3 over HTTP with a private-app token (scopes: crm.objects.contacts.read/write).
 * Push: batch upsert keyed by email. Pull: contact search on `lastmodifieddate`.
 */
export class HubSpotProvider extends CrmSyncProvider {
  readonly name = 'hubspot' as const;

  constructor(
    private readonly env: Pick<Env, 'HUBSPOT_ACCESS_TOKEN'>,
    private readonly http: typeof fetch = fetch,
  ) {
    super();
  }

  async upsertContact(c: CrmContactInput) {
    const crm = STAGE_TO_CRM[c.stage];
    const properties: Record<string, string> = {
      email: c.email,
      lifecyclestage: crm.lifecycleStage,
      hs_lead_status: crm.leadStatus,
    };
    const optional: Record<string, string | number | null | undefined> = {
      firstname: c.firstName,
      lastname: c.lastName,
      phone: c.phone,
      jobtitle: c.title,
      company: c.company,
      country: c.country,
      leadflow_score: c.score,
      leadflow_tier: c.tier,
    };
    for (const [k, v] of Object.entries(optional)) if (v !== null && v !== undefined) properties[k] = String(v);
    const res = await this.call<{ results: Array<{ id: string; new?: boolean }> }>('POST', '/crm/v3/objects/contacts/batch/upsert', {
      inputs: [{ idProperty: 'email', id: c.email, properties }],
    });
    const result = res.results[0];
    if (!result) throw new Error('HubSpot returned no contact');
    return { externalId: result.id, created: !!result.new };
  }

  async changedSince(since: Date, limit = 100): Promise<CrmContactChange[]> {
    const res = await this.call<{ results: Array<{ id: string; properties: Record<string, string | null>; updatedAt: string }> }>('POST', '/crm/v3/objects/contacts/search', {
      filterGroups: [{ filters: [{ propertyName: 'lastmodifieddate', operator: 'GT', value: String(since.getTime()) }] }],
      sorts: [{ propertyName: 'lastmodifieddate', direction: 'ASCENDING' }],
      properties: ['email', 'lifecyclestage', 'hs_lead_status'],
      limit: Math.min(limit, 100),
    });
    return res.results
      .filter((r) => r.properties.email)
      .map((r) => ({ externalId: r.id, email: r.properties.email!, lifecycleStage: r.properties.lifecyclestage ?? null, leadStatus: r.properties.hs_lead_status ?? null, updatedAt: new Date(r.updatedAt) }));
  }

  private async call<T>(method: string, path: string, body: unknown): Promise<T> {
    if (!this.env.HUBSPOT_ACCESS_TOKEN) throw new Error('HUBSPOT_ACCESS_TOKEN is not set');
    const res = await this.http(`${BASE}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.env.HUBSPOT_ACCESS_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HubSpot ${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
    return JSON.parse(text) as T;
  }
}
