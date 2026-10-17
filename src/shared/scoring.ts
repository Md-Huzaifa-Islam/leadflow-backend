import { z } from 'zod';
import { TIERS, type Tier } from './enums';

/** The strict contract every LLM response must satisfy. */
export const scoreResultSchema = z
  .object({
    score: z.number().int().min(0).max(100),
    tier: z.enum(TIERS),
    reasons: z.array(z.string().min(1).max(200)).length(3),
    suggestedNextAction: z.string().min(1).max(300),
  })
  .strict();
export type ScoreResult = z.infer<typeof scoreResultSchema>;

export interface IdealCustomerProfile {
  industries: string[];
  sizes: string[];
  countries: string[];
  keywords: string[];
}

export interface ScoringInput {
  email: string;
  firstName?: string | null;
  lastName?: string | null;
  title?: string | null;
  companyName?: string | null;
  domain?: string | null;
  industry?: string | null;
  sizeBand?: string | null;
  country?: string | null;
  message?: string | null;
  source?: string | null;
}

export function tierFor(score: number): Tier {
  return score >= 70 ? 'HOT' : score >= 40 ? 'WARM' : 'COLD';
}

const SENIOR = /\b(ceo|cto|cfo|coo|founder|co-founder|owner|president|vp|vice president|head|director|chief)\b/i;

/**
 * Deterministic, explainable scorer. Used as the mock LLM's brain and as the fallback
 * when a real LLM returns invalid output after the repair retries.
 */
export function ruleBasedScore(lead: ScoringInput, icp: IdealCustomerProfile): ScoreResult {
  const lc = (v: string) => v.toLowerCase();
  const signals: Array<{ points: number; reason: string }> = [];
  const has = (list: string[], v?: string | null) => !!v && list.map(lc).includes(lc(v));

  if (has(icp.industries, lead.industry)) signals.push({ points: 25, reason: `Target industry: ${lead.industry}` });
  else if (lead.industry) signals.push({ points: 5, reason: `Industry ${lead.industry} is outside the ICP` });

  if (has(icp.sizes, lead.sizeBand)) signals.push({ points: 20, reason: `Company size ${lead.sizeBand} fits the ICP` });
  else if (lead.sizeBand) signals.push({ points: 5, reason: `Company size ${lead.sizeBand} is outside the ICP` });

  if (has(icp.countries, lead.country)) signals.push({ points: 15, reason: `Located in target market ${lead.country}` });

  if (lead.title && SENIOR.test(lead.title)) signals.push({ points: 20, reason: `Senior decision maker (${lead.title})` });
  else if (lead.title) signals.push({ points: 5, reason: `Contact role: ${lead.title}` });

  const text = lc(`${lead.message ?? ''} ${lead.title ?? ''}`);
  const hits = icp.keywords.filter((k) => k && text.includes(lc(k)));
  if (hits.length) signals.push({ points: Math.min(20, hits.length * 10), reason: `Buying-intent keywords: ${hits.slice(0, 3).join(', ')}` });

  if (!lead.domain) signals.push({ points: -15, reason: 'Personal email address, no company domain' });
  if (lead.source === 'demo-request' || lead.source === 'pricing-page') signals.push({ points: 10, reason: 'Came from a high-intent page' });

  const score = Math.max(0, Math.min(100, 10 + signals.reduce((n, s) => n + s.points, 0)));
  const reasons = signals
    .sort((a, b) => Math.abs(b.points) - Math.abs(a.points))
    .map((s) => s.reason)
    .concat(['Limited information available', 'No strong buying signals yet', 'Standard inbound lead'])
    .slice(0, 3);
  const tier = tierFor(score);
  const suggestedNextAction =
    tier === 'HOT'
      ? 'Call within 15 minutes and book a discovery meeting'
      : tier === 'WARM'
        ? 'Send a personalised email with a relevant case study today'
        : 'Add to the nurture sequence and revisit in 30 days';
  return { score, tier, reasons, suggestedNextAction };
}
