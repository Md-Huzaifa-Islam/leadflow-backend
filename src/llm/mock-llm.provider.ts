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
/** Keyword intent rules used by the mock (the real model reads the whole conversation). */
export function mockIntent(reply: string): 'meeting' | 'question' | 'not_interested' | 'opt_out' | 'other' {
  const r = reply.toLowerCase();
  if (/\b(stop|unsubscribe|opt out)\b/.test(r)) return 'opt_out';
  if (/\b(not interested|no thanks|no thank you|remove me|already (have|use)|not now)\b/.test(r)) return 'not_interested';
  if (/\b(call|meet|meeting|book|demo|chat|talk|schedule|available|tomorrow|next week|slot|time works)\b/.test(r)) return 'meeting';
  if (r.includes('?') || /\b(how|what|which|does|can|price|pricing|cost)\b/.test(r)) return 'question';
  return 'other';
}

/** Short topic from a lead's form message, for the mock's personalised opener. */
function topicOf(message: string | undefined): string | null {
  if (!message) return null;
  const m = message.toLowerCase().match(/\b(demo|pricing|integration|migration|onboarding|security|api|trial|sso|reporting)\b/);
  return m ? m[1]! : null;
}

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
    if (ctx?.task === 'followup') return this.followup(req, tokensIn);
    if (ctx?.task === 'classify') {
      const text = JSON.stringify({ intent: mockIntent(String(req.context?.reply ?? '')) });
      return { text, model: 'mock-classifier-1', tokensIn, tokensOut: Math.ceil(text.length / 4) };
    }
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

  /**
   * Personalised follow-up text built from the request context. With faults on, the same
   * email buckets as scoring get a price mention (invalid): once for "repairable", every
   * time for "persistent", which makes the sender fall back to the step's template.
   */
  private followup(req: LlmRequest, tokensIn: number): LlmResponse {
    const ctx = req.context as { lead: { email: string; firstName?: string | null; message?: string | null; companyName?: string | null }; vars: { repName: string; company: string; bookingLink: string }; step: number };
    const isRepair = req.messages.length > 1;
    const fault = this.faults ? MockLlmProvider.faultFor(ctx.lead.email) : 'none';
    const name = ctx.lead.firstName ? ` ${ctx.lead.firstName}` : '';
    const topic = topicOf(ctx.lead.message ?? undefined);
    const rep = ctx.vars.repName.split(' ')[0];
    let text =
      ctx.step === 0
        ? `Hi${name}, ${rep} from ${ctx.vars.company} here. Thanks for reaching out${topic ? ` about ${topic === 'api' ? 'the API' : topic}` : ''}${ctx.lead.companyName ? ` for ${ctx.lead.companyName}` : ''}. Happy to walk you through it on a short call: ${ctx.vars.bookingLink}`
        : `Hi${name}, just following up${topic ? ` on ${topic === 'api' ? 'the API' : topic}` : ''}. If a quick call helps, pick a time here: ${ctx.vars.bookingLink} – ${rep}`;
    if (fault === 'persistent' || (fault === 'repairable' && !isRepair)) text = `${text} Plans start at $49/month.`;
    return { text, model: 'mock-writer-1', tokensIn, tokensOut: Math.ceil(text.length / 4) };
  }
}
