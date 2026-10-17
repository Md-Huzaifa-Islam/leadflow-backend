import { Injectable, Logger } from '@nestjs/common';
import type { Lead } from '@prisma/client';
import { LlmProvider, type LlmMessage } from '../llm/llm.provider';
import { PrismaService } from '../prisma/prisma.service';
import { ruleBasedScore, scoreResultSchema, type IdealCustomerProfile, type ScoreResult } from '../shared';
import { leadPrompt, PROMPT_VERSION, repairPrompt, systemPrompt } from './prompt';

export const MAX_REPAIRS = 2;

export const DEFAULT_ICP: IdealCustomerProfile = {
  industries: ['SaaS', 'Fintech'],
  sizes: ['51-200', '201-1000', '1000+'],
  countries: ['US', 'GB', 'DE'],
  keywords: ['demo', 'pricing'],
};

export interface ScoreOutcome {
  result: ScoreResult;
  provider: string;
  attempts: number;
  fallback: boolean;
}

/** Pulls the first JSON object out of a model response (tolerates code fences / prose). */
export function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = (fenced ? fenced[1]! : text).trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('No JSON object found');
  return JSON.parse(body.slice(start, end + 1));
}

/**
 * LLM scoring with a strict contract: the response must satisfy `scoreResultSchema`.
 * Invalid output gets up to two repair retries (the model sees its answer and the
 * validation error); after that the deterministic rule-based scorer is used. Every
 * attempt, valid or not, is stored as a ScoreAttempt.
 */
@Injectable()
export class ScorerService {
  private readonly logger = new Logger(ScorerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: LlmProvider,
  ) {}

  async profile(): Promise<IdealCustomerProfile & { promptVersion: string }> {
    const row = await this.prisma.scoringProfile.findFirst({ orderBy: { updatedAt: 'desc' } });
    return row ?? { ...DEFAULT_ICP, promptVersion: PROMPT_VERSION };
  }

  async score(lead: Lead, correlationId?: string): Promise<ScoreOutcome> {
    const icp = await this.profile();
    const input = { ...lead };
    const system = systemPrompt(icp);
    const messages: LlmMessage[] = [{ role: 'user', content: leadPrompt(input) }];

    for (let attempt = 1; attempt <= 1 + MAX_REPAIRS; attempt++) {
      const started = Date.now();
      let raw = '';
      let model = 'unknown';
      let tokensIn = 0;
      let tokensOut = 0;
      let error: string | null = null;
      let result: ScoreResult | null = null;
      try {
        const res = await this.llm.complete({ system, messages, maxTokens: 4_000, context: { task: 'score', lead: input, icp } });
        ({ text: raw, model, tokensIn, tokensOut } = res);
        const parsed = scoreResultSchema.safeParse(extractJson(raw));
        if (parsed.success) result = parsed.data;
        else error = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ');
      } catch (err) {
        error = (err as Error).message.slice(0, 500);
      }
      await this.prisma.scoreAttempt.create({
        data: {
          leadId: lead.id,
          provider: this.llm.name,
          model,
          promptVersion: icp.promptVersion,
          attempt,
          rawOutput: raw.slice(0, 4_000),
          valid: result !== null,
          error,
          latencyMs: Date.now() - started,
          tokensIn,
          tokensOut,
        },
      });
      if (result) return { result, provider: this.llm.name, attempts: attempt, fallback: false };

      this.logger.warn({ correlationId, leadId: lead.id, attempt, error }, 'Invalid LLM score output');
      if (raw) messages.push({ role: 'assistant', content: raw.slice(0, 4_000) });
      messages.push({ role: 'user', content: repairPrompt(error ?? 'invalid output') });
    }

    const started = Date.now();
    const result = ruleBasedScore(input, icp);
    await this.prisma.scoreAttempt.create({
      data: {
        leadId: lead.id,
        provider: 'rules',
        model: 'rule-based',
        promptVersion: icp.promptVersion,
        attempt: 2 + MAX_REPAIRS,
        rawOutput: JSON.stringify(result),
        valid: true,
        latencyMs: Date.now() - started,
      },
    });
    return { result, provider: 'rules', attempts: 2 + MAX_REPAIRS, fallback: true };
  }
}
