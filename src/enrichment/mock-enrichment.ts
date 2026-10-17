import { createHash } from 'node:crypto';
import { companyDomain, MOCK_COMPANIES, SIZE_BANDS } from '../shared';

export interface Enrichment {
  companyName: string | null;
  domain: string | null;
  industry: string | null;
  sizeBand: string | null;
  country: string | null;
  websiteTitle: string | null;
}

const BY_DOMAIN = new Map(MOCK_COMPANIES.map((c) => [c.domain, c]));

const TLD_COUNTRY: Array<[string, string]> = [
  ['.co.uk', 'GB'], ['.uk', 'GB'], ['.com.au', 'AU'], ['.de', 'DE'], ['.fr', 'FR'], ['.nl', 'NL'],
  ['.es', 'ES'], ['.se', 'SE'], ['.ca', 'CA'], ['.in', 'IN'], ['.ch', 'CH'], ['.it', 'IT'],
];

const INDUSTRY_HINTS: Array<[RegExp, string]> = [
  [/pay|bank|fin|ledger|capital|insur|lend/, 'Fintech'],
  [/health|med|clinic|care|pharma|bio/, 'Healthcare'],
  [/shop|store|cart|commerce|retail/, 'E-commerce'],
  [/logist|freight|ship|cargo|fleet/, 'Logistics'],
  [/edu|learn|academy|school|course/, 'Education'],
  [/sec|guard|shield|vault|cyber/, 'Cybersecurity'],
  [/media|studio|tv|news|film|stream/, 'Media'],
  [/realty|estate|homes|property/, 'Real Estate'],
  [/mfg|manufact|forge|works|industr|factory/, 'Manufacturing'],
  [/soft|cloud|app|data|tech|labs|ai|dev|ops|\.io$/, 'SaaS'],
];

/**
 * Deterministic enrichment: a lookup in the fictional company directory, then heuristics
 * (TLD → country, domain keywords → industry, a stable hash → size band, domain → name).
 */
export function mockEnrich(email: string): Enrichment {
  const domain = companyDomain(email);
  if (!domain) {
    return { companyName: null, domain: null, industry: null, sizeBand: null, country: null, websiteTitle: null };
  }
  const known = BY_DOMAIN.get(domain);
  if (known) return { ...known, domain };

  const country = TLD_COUNTRY.find(([tld]) => domain.endsWith(tld))?.[1] ?? 'US';
  const base = domain.split('.')[0]!;
  const industry = INDUSTRY_HINTS.find(([re]) => re.test(domain))?.[1] ?? 'Other';
  const hash = createHash('sha256').update(domain).digest()[0]!;
  const companyName = base
    .split(/[-_]/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
  return {
    companyName,
    domain,
    industry,
    sizeBand: SIZE_BANDS[hash % SIZE_BANDS.length]!,
    country,
    websiteTitle: `${companyName} — Home`,
  };
}
