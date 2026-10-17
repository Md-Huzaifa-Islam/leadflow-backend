import { companyDomain, normalizeEmail, normalizeName } from './normalize';
import { describeGroup, evaluateCondition, evaluateGroup, type ConditionGroup } from './rules';
import { ruleBasedScore, scoreResultSchema, tierFor } from './scoring';

describe('normalizeEmail', () => {
  it.each([
    ['Jane.Doe+promo@Gmail.com', 'janedoe@gmail.com'],
    ['jane.doe@googlemail.com', 'janedoe@gmail.com'],
    ['  JANE@Acme.io ', 'jane@acme.io'],
    ['jane+sales@acme.io', 'jane+sales@acme.io'],
    ['j.doe@acme.io', 'j.doe@acme.io'],
  ])('%s → %s', (input, expected) => expect(normalizeEmail(input)).toBe(expected));

  it('treats free mailbox providers as having no company domain', () => {
    expect(companyDomain('a@gmail.com')).toBeNull();
    expect(companyDomain('a@acmeanalytics.com')).toBe('acmeanalytics.com');
  });

  it('normalizes names for the domain + name match', () => {
    expect(normalizeName('  José   ÁLVAREZ ')).toBe('jose alvarez');
  });
});

describe('rule evaluator', () => {
  const lead = { country: 'DE', industry: 'SaaS', score: 82, tier: 'HOT', sizeBand: '51-200', email: 'a@x.de', title: null };

  it.each([
    [{ field: 'country', op: 'eq', value: 'de' }, true],
    [{ field: 'country', op: 'neq', value: 'US' }, true],
    [{ field: 'country', op: 'in', value: ['FR', 'DE'] }, true],
    [{ field: 'country', op: 'not_in', value: ['FR', 'DE'] }, false],
    [{ field: 'industry', op: 'contains', value: 'saa' }, true],
    [{ field: 'score', op: 'gte', value: 82 }, true],
    [{ field: 'score', op: 'gt', value: 82 }, false],
    [{ field: 'score', op: 'lt', value: 90 }, true],
    [{ field: 'score', op: 'lte', value: 81 }, false],
    [{ field: 'title', op: 'exists' }, false],
    [{ field: 'title', op: 'not_exists' }, true],
    [{ field: 'companyName', op: 'eq', value: 'x' }, false],
  ] as const)('%j → %s', (condition, expected) => {
    expect(evaluateCondition(condition as never, lead)).toBe(expected);
  });

  it('combines nested AND / OR groups', () => {
    const group: ConditionGroup = {
      combinator: 'AND',
      rules: [
        { field: 'country', op: 'in', value: ['DE', 'FR'] },
        { combinator: 'OR', rules: [{ field: 'tier', op: 'eq', value: 'COLD' }, { field: 'score', op: 'gte', value: 80 }] },
      ],
    };
    expect(evaluateGroup(group, lead)).toBe(true);
    expect(evaluateGroup(group, { ...lead, score: 50 })).toBe(false);
    expect(evaluateGroup(group, { ...lead, country: 'US' })).toBe(false);
    expect(describeGroup(group)).toBe('country is one of DE, FR AND (tier equals COLD OR score ≥ 80)');
  });

  it('treats an empty group as a catch-all', () => {
    expect(evaluateGroup({ combinator: 'AND', rules: [] }, {})).toBe(true);
  });

  it('never matches numeric comparisons on missing values', () => {
    expect(evaluateCondition({ field: 'score', op: 'lt', value: 50 }, {})).toBe(false);
  });
});

describe('rule-based scorer', () => {
  const icp = { industries: ['SaaS'], sizes: ['51-200', '201-1000'], countries: ['US', 'DE'], keywords: ['pricing', 'demo'] };

  it('produces output that satisfies the strict LLM schema', () => {
    const result = ruleBasedScore({ email: 'a@x.io', domain: 'x.io', industry: 'SaaS', sizeBand: '51-200', country: 'DE', title: 'VP Sales', message: 'Can we get a demo and pricing?' }, icp);
    expect(scoreResultSchema.parse(result)).toEqual(result);
    expect(result.tier).toBe('HOT');
    expect(result.reasons).toHaveLength(3);
  });

  it('scores personal emails with no signals as cold', () => {
    const result = ruleBasedScore({ email: 'a@gmail.com', domain: null }, icp);
    expect(result.tier).toBe('COLD');
    expect(result.reasons[0]).toMatch(/Personal email/);
  });

  it('maps scores to tiers', () => {
    expect([tierFor(70), tierFor(69), tierFor(40), tierFor(39)]).toEqual(['HOT', 'WARM', 'WARM', 'COLD']);
  });
});
