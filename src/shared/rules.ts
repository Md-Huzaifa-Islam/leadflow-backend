import { z } from 'zod';

/** Lead fields that routing rules can test. */
export const RULE_FIELDS = {
  country: { label: 'Country', type: 'string' },
  industry: { label: 'Industry', type: 'string' },
  sizeBand: { label: 'Company size', type: 'string' },
  source: { label: 'Source', type: 'string' },
  tier: { label: 'Tier', type: 'string' },
  score: { label: 'Score', type: 'number' },
  domain: { label: 'Domain', type: 'string' },
  email: { label: 'Email', type: 'string' },
  companyName: { label: 'Company', type: 'string' },
  title: { label: 'Job title', type: 'string' },
} as const;
export type RuleField = keyof typeof RULE_FIELDS;

export const OPERATORS = {
  eq: 'equals',
  neq: 'does not equal',
  in: 'is one of',
  not_in: 'is not one of',
  contains: 'contains',
  gt: '>',
  gte: '≥',
  lt: '<',
  lte: '≤',
  exists: 'is set',
  not_exists: 'is empty',
} as const;
export type Operator = keyof typeof OPERATORS;

const fieldSchema = z.enum(Object.keys(RULE_FIELDS) as [RuleField, ...RuleField[]]);
const operatorSchema = z.enum(Object.keys(OPERATORS) as [Operator, ...Operator[]]);
const valueSchema = z.union([z.string().max(200), z.number(), z.array(z.union([z.string().max(200), z.number()])).max(100)]);

export const conditionSchema = z.object({ field: fieldSchema, op: operatorSchema, value: valueSchema.optional() });
export type Condition = z.infer<typeof conditionSchema>;

export interface ConditionGroup {
  combinator: 'AND' | 'OR';
  rules: Array<Condition | ConditionGroup>;
}

export const conditionGroupSchema: z.ZodType<ConditionGroup> = z.lazy(() =>
  z.object({
    combinator: z.enum(['AND', 'OR']),
    rules: z.array(z.union([conditionSchema, conditionGroupSchema])).max(50),
  }),
);

export type RuleSubject = Partial<Record<RuleField, string | number | null | undefined>>;

const isGroup = (r: Condition | ConditionGroup): r is ConditionGroup => 'combinator' in r;
const norm = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : v);

export function evaluateCondition(c: Condition, subject: RuleSubject): boolean {
  const actual = norm(subject[c.field]);
  const present = actual !== null && actual !== undefined && actual !== '';
  const expected = Array.isArray(c.value) ? c.value.map(norm) : norm(c.value);
  switch (c.op) {
    case 'exists':
      return present;
    case 'not_exists':
      return !present;
    case 'eq':
      return present && actual === expected;
    case 'neq':
      return actual !== expected;
    case 'in':
      return present && Array.isArray(expected) && expected.includes(actual);
    case 'not_in':
      return !Array.isArray(expected) || !expected.includes(actual);
    case 'contains':
      return present && typeof actual === 'string' && typeof expected === 'string' && actual.includes(expected);
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const a = Number(actual);
      const b = Number(expected);
      if (!present || Number.isNaN(a) || Number.isNaN(b)) return false;
      return c.op === 'gt' ? a > b : c.op === 'gte' ? a >= b : c.op === 'lt' ? a < b : a <= b;
    }
  }
}

/** An empty group matches everything (a catch-all rule). */
export function evaluateGroup(group: ConditionGroup, subject: RuleSubject): boolean {
  if (group.rules.length === 0) return true;
  const results = group.rules.map((r) => (isGroup(r) ? evaluateGroup(r, subject) : evaluateCondition(r, subject)));
  return group.combinator === 'AND' ? results.every(Boolean) : results.some(Boolean);
}

/** Human-readable form, e.g. `country is one of DE, FR AND (tier equals HOT OR score ≥ 80)`. */
export function describeGroup(group: ConditionGroup, nested = false): string {
  if (group.rules.length === 0) return 'any lead';
  const parts = group.rules.map((r) => {
    if (isGroup(r)) return describeGroup(r, true);
    const value = Array.isArray(r.value) ? r.value.join(', ') : (r.value ?? '');
    return `${RULE_FIELDS[r.field].label.toLowerCase()} ${OPERATORS[r.op]}${value !== '' ? ` ${value}` : ''}`;
  });
  const text = parts.join(` ${group.combinator} `);
  return nested && parts.length > 1 ? `(${text})` : text;
}
