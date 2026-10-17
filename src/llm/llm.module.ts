import { Global, Module } from '@nestjs/common';
import { ENV, type Env } from '../config/env';
import { AnthropicProvider } from './anthropic.provider';
import { LlmProvider } from './llm.provider';
import { MockLlmProvider } from './mock-llm.provider';
import { OpenAiProvider } from './openai.provider';

@Global()
@Module({
  providers: [
    {
      provide: LlmProvider,
      inject: [ENV],
      useFactory: (env: Env) =>
        env.llmProvider === 'openai'
          ? new OpenAiProvider(env)
          : env.llmProvider === 'anthropic'
            ? new AnthropicProvider(env)
            : new MockLlmProvider(env.MOCK_LLM_FAULTS),
    },
  ],
  exports: [LlmProvider],
})
export class LlmModule {}
