import type { Lead } from '@prisma/client';
import { LlmProvider, type LlmRequest, type LlmResponse } from '../llm/llm.provider';
import { MockLlmProvider } from '../llm/mock-llm.provider';
import type { PrismaService } from '../prisma/prisma.service';
import { extractJson, ScorerService } from './scorer.service';

const VALID = { score: 82, tier: 'HOT', reasons: ['a', 'b', 'c'], suggestedNextAction: 'Call now' };

class ScriptedLlm extends LlmProvider {
  readonly name = 'openai' as const;
  readonly requests: LlmRequest[] = [];
  constructor(private readonly script: Array<string | Error>) {
    super();
  }
  async complete(req: LlmRequest): Promise<LlmResponse> {
    this.requests.push(JSON.parse(JSON.stringify(req)));
    const next = this.script.shift();
    if (next instanceof Error) throw next;
    return { text: next ?? '', model: 'gpt-test', tokensIn: 100, tokensOut: 20 };
  }
}

function setup(script: Array<string | Error>) {
  const attempts: Array<Record<string, unknown>> = [];
  const prisma = {
    scoringProfile: { findFirst: async () => null },
    scoreAttempt: { create: async ({ data }: { data: Record<string, unknown> }) => attempts.push(data) },
  } as unknown as PrismaService;
  const llm = new ScriptedLlm(script);
  return { scorer: new ScorerService(prisma, llm), llm, attempts };
}

const lead = { id: 'lead-1', email: 'ceo@acme.io', domain: 'acme.io', industry: 'SaaS', sizeBand: '51-200', country: 'US', title: 'CEO' } as Lead;

describe('ScorerService', () => {
  it('accepts valid JSON on the first attempt', async () => {
    const { scorer, attempts } = setup([JSON.stringify(VALID)]);
    const outcome = await scorer.score(lead);
    expect(outcome).toMatchObject({ result: VALID, provider: 'openai', attempts: 1, fallback: false });
    expect(attempts).toEqual([expect.objectContaining({ attempt: 1, valid: true, model: 'gpt-test', tokensIn: 100, tokensOut: 20 })]);
  });

  it('repairs invalid output by showing the model its answer and the validation error', async () => {
    const { scorer, llm, attempts } = setup(['{"score": "high", "tier": "HOT"}', JSON.stringify(VALID)]);
    const outcome = await scorer.score(lead);
    expect(outcome).toMatchObject({ attempts: 2, fallback: false });
    expect(attempts.map((a) => a.valid)).toEqual([false, true]);
    expect(attempts[0]!.error).toMatch(/score/);
    const repair = llm.requests[1]!;
    expect(repair.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(repair.messages[2]!.content).toMatch(/not valid/);
  });

  it('falls back to the rule-based scorer after two failed repairs', async () => {
    const { scorer, attempts } = setup(['nope', '{"tier": "HOT"}', '{"score": 101, "tier": "HOT", "reasons": [], "suggestedNextAction": "x"}']);
    const outcome = await scorer.score(lead);
    expect(outcome).toMatchObject({ provider: 'rules', fallback: true, attempts: 4 });
    expect(attempts.map((a) => [a.provider, a.valid])).toEqual([
      ['openai', false],
      ['openai', false],
      ['openai', false],
      ['rules', true],
    ]);
    expect(outcome.result.reasons).toHaveLength(3);
  });

  it('treats provider errors as failed attempts and still produces a score', async () => {
    const { scorer, attempts } = setup([new Error('503 overloaded'), new Error('timeout'), new Error('timeout')]);
    const outcome = await scorer.score(lead);
    expect(outcome.fallback).toBe(true);
    expect(attempts[0]!.error).toBe('503 overloaded');
  });

  it('rejects extra keys (strict schema)', async () => {
    const { scorer } = setup([JSON.stringify({ ...VALID, confidence: 0.9 }), JSON.stringify(VALID)]);
    expect((await scorer.score(lead)).attempts).toBe(2);
  });
});

describe('extractJson', () => {
  it('pulls JSON out of code fences and surrounding prose', () => {
    expect(extractJson('Here you go:\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson('Sure! {"a": {"b": 2}} Thanks')).toEqual({ a: { b: 2 } });
    expect(() => extractJson('no json')).toThrow();
  });
});

describe('MockLlmProvider', () => {
  it('assigns stable fault buckets by email', () => {
    const buckets = Array.from({ length: 1000 }, (_, i) => MockLlmProvider.faultFor(`user${i}@x.io`));
    const share = (b: string) => buckets.filter((x) => x === b).length / buckets.length;
    expect(share('persistent')).toBeGreaterThan(0.02);
    expect(share('persistent')).toBeLessThan(0.07);
    expect(share('repairable')).toBeGreaterThan(0.06);
    expect(share('repairable')).toBeLessThan(0.14);
    expect(MockLlmProvider.faultFor('User5@X.io')).toBe(MockLlmProvider.faultFor('user5@x.io'));
  });
});
