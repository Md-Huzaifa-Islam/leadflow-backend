import request from 'supertest';
import type { App } from 'supertest/types';
import { MockLlmProvider } from '../src/llm/mock-llm.provider';
import { createSources, db, resetDb } from './db';
import { closeApp, getApp } from './helpers';
import { startWorker, stopWorker, waitFor } from './worker';

/** Finds an email (at a known company) whose mock-LLM fault bucket is `fault`. */
function emailWithFault(fault: 'none' | 'repairable' | 'persistent') {
  for (let i = 0; ; i++) {
    const email = `buyer${i}@cloudnest.io`;
    if (MockLlmProvider.faultFor(email) === fault) return email;
  }
}

describe('pipeline: intake → enrich → score', () => {
  let server: App;

  beforeAll(async () => {
    await resetDb();
    await createSources();
    await db.scoringProfile.create({ data: { industries: ['SaaS'], sizes: ['1000+'], countries: ['US'], keywords: ['demo'], promptVersion: 'v1' } });
    server = (await getApp()).getHttpServer();
    await startWorker();
  });
  afterAll(async () => {
    await stopWorker();
    await closeApp();
  });

  async function submit(email: string, extra: object = {}) {
    await request(server).post('/api/v1/intake/form/website').send({ email, first_name: 'Test', title: 'VP Engineering', message: 'Can we book a demo?', ...extra }).expect(202);
    return waitFor(() => db.lead.findFirst({ where: { email, scoredAt: { not: null } } }), 15_000, `scored ${email}`);
  }

  it('enriches from the company directory and scores against the ICP', async () => {
    const lead = await submit(emailWithFault('none'));
    expect(lead).toMatchObject({ companyName: 'CloudNest', industry: 'SaaS', sizeBand: '1000+', country: 'US', tier: 'HOT' });
    expect(lead.score).toBeGreaterThanOrEqual(70);
    expect(lead.scoreReasons).toHaveLength(3);
    expect(lead.nextAction).toBeTruthy();
    const types = (await db.activity.findMany({ where: { leadId: lead.id }, orderBy: { createdAt: 'asc' } })).map((a) => a.type);
    expect(types.slice(0, 3)).toEqual(['CREATED', 'ENRICHED', 'SCORED']);
    const attempts = await db.scoreAttempt.findMany({ where: { leadId: lead.id } });
    expect(attempts).toEqual([expect.objectContaining({ attempt: 1, valid: true, provider: 'mock', promptVersion: 'v1' })]);
  });

  it('keeps values the lead supplied over inferred ones', async () => {
    const lead = await submit(`keep-${emailWithFault('none')}`, { company: 'My Own Name', country: 'de' });
    expect(lead).toMatchObject({ companyName: 'My Own Name', country: 'DE', industry: 'SaaS' });
  });

  it('records the failed attempt and the successful repair', async () => {
    const lead = await submit(emailWithFault('repairable'));
    const attempts = await db.scoreAttempt.findMany({ where: { leadId: lead.id }, orderBy: { attempt: 'asc' } });
    expect(attempts.map((a) => [a.attempt, a.valid])).toEqual([
      [1, false],
      [2, true],
    ]);
    expect(attempts[0]!.error).toBeTruthy();
  });

  it('falls back to the rule-based scorer when output stays invalid', async () => {
    const lead = await submit(emailWithFault('persistent'));
    const attempts = await db.scoreAttempt.findMany({ where: { leadId: lead.id }, orderBy: { attempt: 'asc' } });
    expect(attempts.map((a) => [a.provider, a.valid])).toEqual([
      ['mock', false],
      ['mock', false],
      ['mock', false],
      ['rules', true],
    ]);
    const scored = await db.activity.findFirstOrThrow({ where: { leadId: lead.id, type: 'SCORED' } });
    expect(scored.payload).toMatchObject({ provider: 'rules', fallback: true });
    expect(lead.tier).toBeTruthy();
  });

  it('queues routing once scoring is done', async () => {
    const lead = await submit(emailWithFault('none').replace('buyer', 'route'));
    const { QueueService } = await import('../src/queues/queue.service');
    const job = await (await getApp()).get(QueueService).get('route').getJob(`route-${lead.id}`);
    expect(job?.data).toMatchObject({ leadId: lead.id, correlationId: lead.correlationId });
  });
});
