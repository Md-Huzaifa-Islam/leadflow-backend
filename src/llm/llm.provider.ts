export interface LlmMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface LlmRequest {
  system: string;
  messages: LlmMessage[];
  maxTokens?: number;
  /** Structured copy of the prompt input. Real providers ignore it; the mock reasons over it. */
  context?: Record<string, unknown>;
}

export interface LlmResponse {
  text: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
}

/** Chat-completion style interface implemented by OpenAI, Anthropic and the mock. */
export abstract class LlmProvider {
  abstract readonly name: 'mock' | 'openai' | 'anthropic';
  abstract complete(req: LlmRequest): Promise<LlmResponse>;
}
