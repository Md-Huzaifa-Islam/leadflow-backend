import { crmToStage, signWebhook, STAGE_TO_CRM, STAGES, verifyWebhook } from '../shared';
import { HubSpotProvider } from './hubspot.provider';

describe('CRM stage mapping', () => {
  it('round-trips every stage', () => {
    for (const stage of STAGES) {
      const { lifecycleStage, leadStatus } = STAGE_TO_CRM[stage];
      expect(crmToStage(lifecycleStage, leadStatus)).toBe(stage);
    }
  });

  it('ignores ambiguous or unknown values instead of moving a lead backwards', () => {
    expect(crmToStage('lead', null)).toBeNull();
    expect(crmToStage('other', 'OPEN')).toBeNull();
    expect(crmToStage('subscriber', 'NEW')).toBeNull();
    expect(crmToStage(null, null)).toBeNull();
    expect(crmToStage('CUSTOMER', null)).toBe('WON');
  });
});

describe('webhook signatures', () => {
  const secret = 'whsec_test';
  const body = JSON.stringify({ event: 'lead.created', id: 1 });

  it('verifies a valid signature', () => {
    expect(verifyWebhook(secret, body, signWebhook(secret, body).header)).toBe(true);
  });

  it('rejects a tampered body, wrong secret, malformed header and stale timestamp', () => {
    const { header } = signWebhook(secret, body);
    expect(verifyWebhook(secret, body.replace('1', '2'), header)).toBe(false);
    expect(verifyWebhook('other', body, header)).toBe(false);
    expect(verifyWebhook(secret, body, 'garbage')).toBe(false);
    expect(verifyWebhook(secret, body, 't=1,v1=abc')).toBe(false);
    const old = signWebhook(secret, body, Math.floor(Date.now() / 1000) - 600).header;
    expect(verifyWebhook(secret, body, old)).toBe(false);
  });

  it('matches a known HMAC-SHA256 vector', () => {
    // printf '1700000000.{}' | openssl dgst -sha256 -hmac key
    expect(signWebhook('key', '{}', 1_700_000_000).v1).toBe(require('node:crypto').createHmac('sha256', 'key').update('1700000000.{}').digest('hex'));
  });
});

describe('HubSpotProvider', () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const reply = (body: unknown, status = 200) =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init! });
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
  beforeEach(() => (calls.length = 0));

  it('upserts a contact by email with mapped lifecycle stage and lead status', async () => {
    const hs = new HubSpotProvider({ HUBSPOT_ACCESS_TOKEN: 'pat-123' }, reply({ results: [{ id: '901', new: true }] }));
    const res = await hs.upsertContact({ email: 'ada@x.io', firstName: 'Ada', lastName: null, stage: 'QUALIFIED', score: 88, ownerEmail: 'rep@x.io' });
    expect(res).toEqual({ externalId: '901', created: true });
    expect(calls[0]!.url).toBe('https://api.hubapi.com/crm/v3/objects/contacts/batch/upsert');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer pat-123');
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      inputs: [{ idProperty: 'email', id: 'ada@x.io', properties: { email: 'ada@x.io', firstname: 'Ada', lifecyclestage: 'salesqualifiedlead', hs_lead_status: 'OPEN_DEAL', leadflow_score: '88' } }],
    });
  });

  it('searches contacts modified since the watermark', async () => {
    const hs = new HubSpotProvider({ HUBSPOT_ACCESS_TOKEN: 'pat' }, reply({ results: [{ id: '7', updatedAt: '2026-10-17T10:00:00Z', properties: { email: 'a@x.io', lifecyclestage: 'customer', hs_lead_status: null } }] }));
    const since = new Date('2026-10-17T09:00:00Z');
    expect(await hs.changedSince(since)).toEqual([{ externalId: '7', email: 'a@x.io', lifecycleStage: 'customer', leadStatus: null, updatedAt: new Date('2026-10-17T10:00:00Z') }]);
    const body = JSON.parse(calls[0]!.init.body as string);
    expect(calls[0]!.url).toBe('https://api.hubapi.com/crm/v3/objects/contacts/search');
    expect(body.filterGroups[0].filters[0]).toEqual({ propertyName: 'lastmodifieddate', operator: 'GT', value: String(since.getTime()) });
  });

  it('surfaces API errors with the status code', async () => {
    const hs = new HubSpotProvider({ HUBSPOT_ACCESS_TOKEN: 'pat' }, reply({ message: 'expired' }, 401));
    await expect(hs.upsertContact({ email: 'a@x.io', stage: 'NEW' })).rejects.toThrow(/401/);
    await expect(new HubSpotProvider({}, reply({})).changedSince(new Date())).rejects.toThrow(/HUBSPOT_ACCESS_TOKEN/);
  });
});
