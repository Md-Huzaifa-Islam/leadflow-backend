import type { Env } from '../config/env';
import { LlmProvider, type LlmRequest, type LlmResponse } from './llm.provider';

/** OpenAI Chat Completions with JSON mode (https://platform.openai.com/docs/api-reference/chat). */
export class OpenAiProvider extends LlmProvider {
  readonly name = 'openai' as const;

  constructor(private readonly env: Env) {
    super();
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: this.env.OPENAI_MODEL,
        temperature: 0,
        max_tokens: req.maxTokens ?? 400,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: req.system }, ...req.messages],
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`OpenAI ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data = (await res.json()) as {
      model: string;
      choices: Array<{ message: { content: string } }>;
      usage?: { prompt_tokens: number; completion_tokens: number };
    };
    return {
      text: data.choices[0]?.message.content ?? '',
      model: data.model,
      tokensIn: data.usage?.prompt_tokens ?? 0,
      tokensOut: data.usage?.completion_tokens ?? 0,
    };
  }
}
