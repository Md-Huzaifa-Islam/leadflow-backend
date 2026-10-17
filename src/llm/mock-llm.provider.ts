import { createHash } from 'node:crypto';
import { ruleBasedScore, type IdealCustomerProfile, type ScoringInput } from '../shared';
import { LlmProvider, type LlmRequest, type LlmResponse } from './llm.provider';

export type MockFault = 'none' | 'repairable' | 'persistent';

/**
 * Deterministic stand-in for an LLM. For scoring requests it returns the rule-based
 * scorer's answer as JSON. With fault injection on, a stable slice of leads (by email
 * hash) gets malformed output: ~10% once (fixed by the repair retry) and ~4% every time
 * (forcing the rule-based fallback), so those paths are visible in demos and tests.
 */
export class MockLlmProvider extends LlmProvider {
  readonly name = 'mock' as const;

  constructor(private readonly faults: boolean) {
    super();
  }

  static faultFor(email: string): MockFault {
    const bucket = createHash('sha256').update(email.toLowerCase()).digest()[0]! % 100;
    return bucket < 4 ? 'persistent' : bucket < 14 ? 'repairable' : 'none';
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const ctx = req.context as { task?: string; lead?: ScoringInput; icp?: IdealCustomerProfile } | undefined;
    const tokensIn = Math.ceil((req.system.length + req.messages.reduce((n, m) => n + m.content.length, 0)) / 4);
    if (ctx?.task !== 'score' || !ctx.lead || !ctx.icp) {
      return { text: '{}', model: 'mock-1', tokensIn, tokensOut: 1 };
    }
    const isRepair = req.messages.length > 1;
    const fault = this.faults ? MockLlmProvider.faultFor(ctx.lead.email) : 'none';
    const result = ruleBasedScore(ctx.lead, ctx.icp);
    let text: string;
    if (fault === 'persistent' || (fault === 'repairable' && !isRepair)) {
      // Typical real-world failure modes: prose around JSON, wrong types, broken syntax.
      text = isRepair
        ? JSON.stringify({ ...result, score: `${result.score}/100` })
        : `Sure! Here is the score:\n{"score": ${result.score}, "tier": "${result.tier.toLowerCase()}", "reasons": [${JSON.stringify(result.reasons[0])}`;
    } else {
      text = JSON.stringify(result);
    }
    return { text, model: 'mock-scorer-1', tokensIn, tokensOut: Math.ceil(text.length / 4) };
  }
}
