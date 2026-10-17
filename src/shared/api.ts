import { z } from 'zod';
import { LEAD_STATUSES, ROLES, SIZE_BANDS, STAGES, STRATEGIES, TIERS, WEBHOOK_EVENTS } from './enums';
import { conditionGroupSchema, RULE_FIELDS, type RuleField } from './rules';
import { fieldMapSchema } from './schemas';

/** Request contracts of the CRM API (copied into the frontend). */

const csv = <T extends readonly [string, ...string[]]>(values: T) =>
  z
    .union([z.string(), z.array(z.string())])
    .transform((v) => (Array.isArray(v) ? v : v.split(',')).map((s) => s.trim()).filter(Boolean))
    .pipe(z.array(z.enum(values)))
    .optional();

export const LEAD_SORTS = ['createdAt', '-createdAt', 'score', '-score', 'updatedAt', '-updatedAt'] as const;

/** Filters shared by the leads table, saved views and bulk actions. */
export const leadFiltersSchema = z.object({
  q: z.string().trim().max(200).optional(),
  status: csv(LEAD_STATUSES),
  stage: csv(STAGES),
  tier: csv(TIERS),
  /** A user id, `me`, or `none` (unowned). */
  owner: z.union([z.literal('me'), z.literal('none'), z.string().uuid()]).optional(),
  source: z.string().trim().max(100).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});
export type LeadFilters = z.infer<typeof leadFiltersSchema>;

export const leadListQuerySchema = leadFiltersSchema.extend({
  sort: z.enum(LEAD_SORTS).default('-createdAt'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});
export type LeadListQuery = z.infer<typeof leadListQuerySchema>;

const text = (max: number) => z.string().trim().max(max).nullable().optional();

export const leadPatchSchema = z
  .object({
    stage: z.enum(STAGES).optional(),
    firstName: text(80),
    lastName: text(80),
    phone: text(40),
    title: text(120),
    companyName: text(160),
    country: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{2}$/, 'Use a 2-letter country code')
      .transform((v) => v.toUpperCase())
      .nullable()
      .optional(),
    industry: text(80),
    sizeBand: z.enum(SIZE_BANDS).nullable().optional(),
  })
  .strict();
export type LeadPatch = z.infer<typeof leadPatchSchema>;

export const ACTIVITY_INPUT_TYPES = ['NOTE', 'CALL', 'EMAIL'] as const;
export const activityInputSchema = z.object({
  type: z.enum(ACTIVITY_INPUT_TYPES),
  body: z.string().trim().min(1).max(5000),
});

export const reassignSchema = z.object({
  /** A specific rep; omit to let the routing rules pick the next eligible rep. */
  userId: z.string().uuid().optional(),
});

export const bulkActionSchema = z
  .object({
    action: z.enum(['reassign', 'stage']),
    ids: z.array(z.string().uuid()).min(1).max(500),
    /** reassign: a specific rep (omit to let the routing rules choose). */
    userId: z.string().uuid().optional(),
    /** stage: the target stage. */
    stage: z.enum(STAGES).optional(),
  })
  .refine((b) => b.action !== 'stage' || b.stage, { message: 'stage is required for a stage change', path: ['stage'] });
export type BulkAction = z.infer<typeof bulkActionSchema>;

export const savedViewSchema = z.object({
  name: z.string().trim().min(1).max(80),
  filters: leadFiltersSchema.omit({ from: true, to: true }).extend({ from: z.string().optional(), to: z.string().optional() }),
});

// ---------- routing ----------

export const territoriesSchema = z.record(z.string().regex(/^[A-Z]{2}$/), z.string().uuid());

export const routingRuleSchema = z.object({
  name: z.string().trim().min(1).max(120),
  conditions: conditionGroupSchema,
  strategy: z.enum(STRATEGIES),
  teamId: z.string().uuid(),
  territories: territoriesSchema.nullable().optional(),
  enabled: z.boolean().default(true),
  priority: z.number().int().min(0).optional(),
});
export const routingRulePatchSchema = routingRuleSchema.partial();
export const reorderSchema = z.object({ ids: z.array(z.string().uuid()).min(1).max(500) });

const subjectValue = z.union([z.string().max(200), z.number()]).nullable().optional();
export const simulateSchema = z.object(
  Object.fromEntries(Object.keys(RULE_FIELDS).map((k) => [k, subjectValue])) as Record<RuleField, typeof subjectValue>,
);

// ---------- settings ----------

const tags = z.array(z.string().trim().min(1).max(80)).max(50);
export const scoringProfileSchema = z.object({
  industries: tags,
  sizes: z.array(z.enum(SIZE_BANDS)).max(SIZE_BANDS.length),
  countries: z.array(z.string().regex(/^[A-Z]{2}$/)).max(250),
  keywords: tags,
  slaHotMinutes: z.number().int().min(1).max(24 * 60).optional(),
});

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/, 'Use HH:MM');
const isTimezone = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

export const userSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  name: z.string().trim().min(1).max(120),
  role: z.enum(ROLES),
  password: z.string().min(8).max(128),
  active: z.boolean().default(true),
  maxOpenLeads: z.number().int().min(0).max(100_000).default(50),
  timezone: z.string().refine(isTimezone, 'Unknown time zone').default('UTC'),
  workStart: time.default('09:00'),
  workEnd: time.default('17:00'),
  workDays: z.array(z.number().int().min(1).max(7)).max(7).default([1, 2, 3, 4, 5]),
  weight: z.number().int().min(1).max(100).default(1),
  teamIds: z.array(z.string().uuid()).max(50).optional(),
});
export const userPatchSchema = userSchema.partial();

export const teamSchema = z.object({
  name: z.string().trim().min(1).max(80),
  memberIds: z.array(z.string().uuid()).max(500).optional(),
});

export const intakeSourceSchema = z.object({
  key: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{1,62}$/, 'Lowercase letters, digits and dashes'),
  type: z.enum(['FORM', 'WEBHOOK', 'CSV']),
  name: z.string().trim().min(1).max(120),
  fieldMap: fieldMapSchema.default({}),
  active: z.boolean().default(true),
});
export const intakeSourcePatchSchema = intakeSourceSchema.omit({ key: true, type: true }).partial();

export const webhookEndpointSchema = z.object({
  url: z.string().url().max(2000).refine((u) => /^https?:\/\//.test(u), 'Use an http(s) URL'),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1),
  active: z.boolean().default(true),
});
export const webhookEndpointPatchSchema = webhookEndpointSchema.partial();

export const analyticsQuerySchema = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});
