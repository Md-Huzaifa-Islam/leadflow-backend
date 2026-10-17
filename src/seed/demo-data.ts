import type { ConditionGroup } from '../shared';

export const DEMO_PASSWORD = 'Demo1234!';

export const EU_COUNTRIES = ['DE', 'FR', 'NL', 'ES', 'SE', 'CH', 'GB', 'IT'];
export const NA_COUNTRIES = ['US', 'CA'];

/** Reps work 06:00–22:00 local, every day, so the demo routes leads whenever it runs. */
export const REPS = [
  { key: 'rep1', name: 'Sara Ahmed', team: 'EU Sales', timezone: 'Europe/Berlin', weight: 3, maxOpenLeads: 100 },
  { key: 'rep2', name: 'Lukas Becker', team: 'EU Sales', timezone: 'Europe/Berlin', weight: 1, maxOpenLeads: 70 },
  { key: 'rep3', name: 'Chloé Martin', team: 'EU Sales', timezone: 'Europe/Paris', weight: 2, maxOpenLeads: 80 },
  { key: 'rep4', name: 'Mike Johnson', team: 'US Sales', timezone: 'America/New_York', weight: 2, maxOpenLeads: 120 },
  { key: 'rep5', name: 'Emma Davis', team: 'US Sales', timezone: 'America/Chicago', weight: 1, maxOpenLeads: 90 },
  { key: 'rep6', name: 'Diego Ramirez', team: 'US Sales', timezone: 'America/Los_Angeles', weight: 1, maxOpenLeads: 60 },
] as const;

export const ICP = {
  industries: ['SaaS', 'Fintech', 'Cybersecurity', 'Healthcare'],
  sizes: ['51-200', '201-1000', '1000+'],
  countries: ['US', 'CA', 'GB', 'DE', 'FR', 'NL'],
  keywords: ['demo', 'pricing', 'trial', 'integration', 'enterprise', 'migrate', 'budget', 'team'],
};

export interface DemoRule {
  name: string;
  priority: number;
  strategy: 'ROUND_ROBIN' | 'WEIGHTED' | 'LEAST_LOADED' | 'TERRITORY';
  team: 'EU Sales' | 'US Sales';
  conditions: ConditionGroup;
  /** Country → rep key (TERRITORY only). */
  territories?: Record<string, (typeof REPS)[number]['key']>;
}

/** Five rules covering every strategy, evaluated in priority order. */
export const RULES: DemoRule[] = [
  {
    name: 'EU Enterprise',
    priority: 1,
    strategy: 'TERRITORY',
    team: 'EU Sales',
    conditions: {
      combinator: 'AND',
      rules: [
        { field: 'country', op: 'in', value: EU_COUNTRIES },
        { field: 'sizeBand', op: 'in', value: ['201-1000', '1000+'] },
      ],
    },
    territories: { DE: 'rep1', CH: 'rep1', SE: 'rep1', GB: 'rep2', NL: 'rep2', FR: 'rep3', ES: 'rep3', IT: 'rep3' },
  },
  {
    name: 'EU Mid-market',
    priority: 2,
    strategy: 'ROUND_ROBIN',
    team: 'EU Sales',
    conditions: { combinator: 'AND', rules: [{ field: 'country', op: 'in', value: EU_COUNTRIES }] },
  },
  {
    name: 'North America — Hot',
    priority: 3,
    strategy: 'LEAST_LOADED',
    team: 'US Sales',
    conditions: {
      combinator: 'AND',
      rules: [
        { field: 'country', op: 'in', value: NA_COUNTRIES },
        { combinator: 'OR', rules: [{ field: 'tier', op: 'eq', value: 'HOT' }, { field: 'score', op: 'gte', value: 75 }] },
      ],
    },
  },
  {
    name: 'North America',
    priority: 4,
    strategy: 'WEIGHTED',
    team: 'US Sales',
    conditions: { combinator: 'AND', rules: [{ field: 'country', op: 'in', value: NA_COUNTRIES }] },
  },
  {
    name: 'Rest of world',
    priority: 5,
    strategy: 'ROUND_ROBIN',
    team: 'US Sales',
    conditions: { combinator: 'AND', rules: [] },
  },
];

export const SOURCES = [
  { key: 'website', type: 'FORM' as const, name: 'Website contact form', fieldMap: {} },
  { key: 'demo-request', type: 'FORM' as const, name: 'Demo request form', fieldMap: {} },
  {
    key: 'partner-webhook',
    type: 'WEBHOOK' as const,
    name: 'Partner referral webhook',
    // Lead field → JSON path in the partner's payload.
    fieldMap: {
      email: 'contact.email',
      firstName: 'contact.first_name',
      lastName: 'contact.last_name',
      phone: 'contact.phone',
      title: 'contact.job_title',
      companyName: 'company.name',
      message: 'notes',
    },
  },
  { key: 'csv-import', type: 'CSV' as const, name: 'CSV import', fieldMap: {} },
];

export const FIRST_NAMES = ['Ava', 'Liam', 'Noah', 'Olivia', 'Mia', 'Lucas', 'Sofia', 'Elias', 'Hannah', 'Leon', 'Emma', 'Mateo', 'Chloe', 'Arjun', 'Priya', 'Yuki', 'Lars', 'Ingrid', 'Pierre', 'Camille', 'Jonas', 'Freya', 'Omar', 'Layla', 'Ben', 'Grace', 'Ethan', 'Nora', 'Felix', 'Isla'];
export const LAST_NAMES = ['Smith', 'Müller', 'Dubois', 'Garcia', 'Johansson', 'Patel', 'Kim', 'Rossi', 'Jansen', 'Brown', 'Wilson', 'Schmidt', 'Martin', 'Lopez', 'Nguyen', 'Taylor', 'Fischer', 'Bernard', 'Andersson', 'Clarke'];
export const TITLES = ['CEO', 'CTO', 'VP Sales', 'Head of Operations', 'Marketing Manager', 'Software Engineer', 'Founder', 'Director of IT', 'Procurement Lead', 'Analyst', 'COO', 'Product Manager'];
export const MESSAGES = [
  'We would like a demo for our sales team next week.',
  'Can you share pricing for 50 seats?',
  'Looking to migrate from our current CRM before Q1.',
  'Interested in your HubSpot integration.',
  'Just browsing, send me some info.',
  'We have budget approved for an enterprise rollout.',
  'Is there a free trial?',
  'Our team of 12 needs better lead routing.',
  '',
];
export const UNKNOWN_DOMAINS = ['fast-freight.co.uk', 'bluepeak-labs.io', 'medvantage.de', 'retailhub.fr', 'skyline-academy.com', 'quantcore.ai', 'harbor-insure.com', 'tinyshop.es'];
export const FREE_DOMAINS = ['gmail.com', 'outlook.com', 'yahoo.com'];
