import { Module } from '@nestjs/common';
import { ENV, type Env } from '../config/env';
import { EnrichProcessor } from '../enrichment/enrich.processor';
import { EnrichmentProvider } from '../enrichment/enrichment.provider';
import { LlmEnrichmentProvider, MockEnrichmentProvider } from '../enrichment/providers';
import { LlmProvider } from '../llm/llm.provider';
import { ScoreProcessor } from './score.processor';
import { ScorerService } from './scorer.service';

@Module({
  providers: [
    ScorerService,
    ScoreProcessor,
    EnrichProcessor,
    {
      provide: EnrichmentProvider,
      inject: [ENV, LlmProvider],
      useFactory: (env: Env, llm: LlmProvider) =>
        env.ENRICH_WITH_LLM && env.llmProvider !== 'mock' ? new LlmEnrichmentProvider(llm) : new MockEnrichmentProvider(),
    },
  ],
  exports: [ScorerService, ScoreProcessor, EnrichProcessor],
})
export class ScoringModule {}
