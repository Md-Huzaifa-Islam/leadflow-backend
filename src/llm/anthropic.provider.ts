import Anthropic from '@anthropic-ai/sdk';
import type { Env } from '../config/env';
import { LlmProvider, type LlmRequest, type LlmResponse } from './llm.provider';

/**
 * Claude via the official Anthropic SDK. Scoring is a short classification, so effort is
 * `low`; thinking stays on (it can't be disabled on current Opus models). Server-side
 * refusal fallbacks are enabled so a policy decline is retried on the default fallback
 * model inside the same call instead of failing the job.
 */
export class AnthropicProvider extends LlmProvider {
  readonly name = 'anthropic' as const;
  private readonly client: Anthropic;

  constructor(private readonly env: Env) {
    super();
    this.client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, timeout: 60_000, maxRetries: 2 });
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const response = await this.client.beta.messages.create({
      model: this.env.ANTHROPIC_MODEL,
      max_tokens: req.maxTokens ?? 4_000,
      system: req.system,
      messages: req.messages,
      output_config: { effort: 'low' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    if (response.stop_reason === 'refusal') {
      throw new Error(`Claude declined the request (${response.stop_details?.category ?? 'unspecified'})`);
    }
    const text = response.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
    return {
      text,
      model: response.model,
      tokensIn: response.usage.input_tokens,
      tokensOut: response.usage.output_tokens,
    };
  }
}
