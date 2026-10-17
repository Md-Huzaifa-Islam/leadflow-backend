import type { Enrichment } from './mock-enrichment';

/** Company data derived from a lead's email domain. */
export abstract class EnrichmentProvider {
  abstract readonly name: string;
  abstract enrich(email: string): Promise<Enrichment>;
}
