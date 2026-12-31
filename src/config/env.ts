import { z } from 'zod';

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  /** Prefix for BullMQ keys and the SSE pub/sub channel (lets tests run in isolation). */
  QUEUE_PREFIX: z.string().default('leadflow'),

  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_TTL_SECONDS: z.coerce.number().int().positive().default(12 * 3600),
  COOKIE_SECURE: bool.default('false'),
  CORS_ORIGINS: z.string().default('http://localhost:3000'),
  APP_URL: z.string().url().default('http://localhost:3000'),
  /** Public base URL of this API (form embed snippets, webhook endpoints shown in the UI). */
  PUBLIC_API_URL: z.string().url().default('http://localhost:4000'),
  TRUST_PROXY: bool.default('true'),

  /** Public intake limit per source key + IP. */
  INTAKE_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(60),
  LOGIN_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(10),

  /** Worker concurrency per queue in each worker process. */
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(10),
  /** Minutes a HOT lead may stay uncontacted before it is reassigned. */
  SLA_HOT_MINUTES: z.coerce.number().int().positive().default(15),
  CRM_PULL_INTERVAL_MINUTES: z.coerce.number().int().positive().default(10),
  /** Push contacts to the CRM when leads are assigned or change stage. */
  CRM_SYNC_ENABLED: bool.default('true'),
  /** Outbound webhooks: attempts per delivery and the first retry delay (doubles each time). */
  WEBHOOK_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(8),
  WEBHOOK_BACKOFF_MS: z.coerce.number().int().min(10).default(10_000),
  /** Allow webhook endpoints on private/loopback addresses (tests, local receivers). Off in production: SSRF guard. */
  WEBHOOK_ALLOW_PRIVATE_URLS: bool.default('false'),

  LLM_PROVIDER: z.enum(['mock', 'openai', 'anthropic']).optional(),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().default('gpt-4o-mini'),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().default('claude-opus-5-5'),
  /** Use the LLM over fetched homepage text during enrichment (real providers only). */
  ENRICH_WITH_LLM: bool.default('false'),

  CRM_PROVIDER: z.enum(['mock', 'hubspot']).optional(),
  HUBSPOT_ACCESS_TOKEN: z.string().optional(),

  /** SMS / WhatsApp follow-up. `mock` stores messages and lets you play the lead from the UI. */
  MESSAGING_PROVIDER: z.enum(['mock', 'twilio']).optional(),
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  /** SMS sender: a Messaging Service SID (MG...) or a phone number in E.164. */
  TWILIO_SMS_FROM: z.string().optional(),
  /** WhatsApp sender number in E.164 (without the `whatsapp:` prefix). */
  TWILIO_WHATSAPP_FROM: z.string().optional(),
  /** native = LeadFlow's booking page over reps' working hours; calcom = link to Cal.com + its webhook. */
  BOOKING_PROVIDER: z.enum(['native', 'calcom']).default('native'),
  CALCOM_BOOKING_URL: z.string().url().optional(),
  CALCOM_WEBHOOK_SECRET: z.string().optional(),

  /** Deterministic fault injection in the mock LLM so repair/fallback paths are demoable. */
  MOCK_LLM_FAULTS: bool.default('true'),
});

export type Env = z.infer<typeof envSchema> & {
  llmProvider: 'mock' | 'openai' | 'anthropic';
  crmProvider: 'mock' | 'hubspot';
  messagingProvider: 'mock' | 'twilio';
  corsOrigins: string[];
};

let cached: Env | undefined;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== ''));
  const parsed = envSchema.safeParse(cleaned);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  const e = parsed.data;
  if (e.MESSAGING_PROVIDER === 'twilio' && !(e.TWILIO_ACCOUNT_SID && e.TWILIO_AUTH_TOKEN)) {
    throw new Error('Invalid environment configuration:\n  - MESSAGING_PROVIDER=twilio needs TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN');
  }
  if (e.BOOKING_PROVIDER === 'calcom' && !e.CALCOM_BOOKING_URL) {
    throw new Error('Invalid environment configuration:\n  - BOOKING_PROVIDER=calcom needs CALCOM_BOOKING_URL');
  }
  return {
    ...e,
    // Real providers switch on only when their keys are present.
    llmProvider: e.LLM_PROVIDER ?? (e.OPENAI_API_KEY ? 'openai' : e.ANTHROPIC_API_KEY ? 'anthropic' : 'mock'),
    crmProvider: e.CRM_PROVIDER ?? (e.HUBSPOT_ACCESS_TOKEN ? 'hubspot' : 'mock'),
    messagingProvider: e.MESSAGING_PROVIDER ?? (e.TWILIO_ACCOUNT_SID && e.TWILIO_AUTH_TOKEN ? 'twilio' : 'mock'),
    corsOrigins: e.CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean),
  };
}

export function env(): Env {
  cached ??= loadEnv();
  return cached;
}

export const ENV = Symbol('ENV');
