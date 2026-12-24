import { z } from 'zod';
import { TIERS } from './enums';

/** Follow-up contracts and pure helpers (copied into the frontend like the rest of `shared`). */

export const CHANNELS = ['SMS', 'WHATSAPP'] as const;
export type Channel = (typeof CHANNELS)[number];

export const ENROLLMENT_STATUSES = ['ACTIVE', 'REPLIED', 'BOOKED', 'COMPLETED', 'STOPPED', 'OPTED_OUT', 'FAILED'] as const;
export type EnrollmentStatus = (typeof ENROLLMENT_STATUSES)[number];

export const INTENTS = ['meeting', 'question', 'not_interested', 'opt_out', 'other'] as const;
export type Intent = (typeof INTENTS)[number];

/** Placeholders a step text can use. */
export const PLACEHOLDERS = ['firstName', 'repName', 'company', 'bookingLink'] as const;

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');

export const sequenceStepSchema = z.object({
  delayMinutes: z.number().int().min(0).max(60 * 24 * 30),
  mode: z.enum(['ai', 'template']),
  text: z.string().trim().min(1).max(640),
  /** WhatsApp only: approved Twilio Content template, used outside the 24-hour window. */
  whatsappContentSid: z
    .string()
    .trim()
    .regex(/^HX[0-9a-fA-F]{32}$/, 'A Twilio Content SID starts with HX')
    .optional()
    .nullable(),
});
export type SequenceStep = z.infer<typeof sequenceStepSchema>;

export const sequenceSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    channel: z.enum(CHANNELS),
    tiers: z.array(z.enum(TIERS)).max(3),
    steps: z.array(sequenceStepSchema).min(1).max(8),
    enabled: z.boolean().default(true),
  })
  .superRefine((s, ctx) => {
    s.steps.forEach((step, i) => {
      if (step.mode === 'template' && !step.text.includes('{bookingLink}') && i === 0) {
        ctx.addIssue({ code: 'custom', path: ['steps', i, 'text'], message: 'The first message must include {bookingLink}' });
      }
      const unknown = [...step.text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).filter((p) => !(PLACEHOLDERS as readonly string[]).includes(p));
      if (unknown.length) ctx.addIssue({ code: 'custom', path: ['steps', i, 'text'], message: `Unknown placeholder {${unknown[0]}}` });
    });
  });
export type SequenceInput = z.infer<typeof sequenceSchema>;
export const sequencePatchSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  channel: z.enum(CHANNELS).optional(),
  tiers: z.array(z.enum(TIERS)).max(3).optional(),
  steps: z.array(sequenceStepSchema).min(1).max(8).optional(),
  enabled: z.boolean().optional(),
});

export const followupSettingsSchema = z.object({
  enabled: z.boolean(),
  /** Local time window (lead's time zone) in which messages may be sent. */
  sendFrom: hhmm,
  sendUntil: hhmm,
  /** Reply with the booking link when a lead asks for a call. */
  autoReplyBooking: z.boolean(),
  /** Company name used to sign messages. */
  companyName: z.string().trim().min(1).max(80),
});
export type FollowupSettings = z.infer<typeof followupSettingsSchema>;
export const DEFAULT_FOLLOWUP_SETTINGS: FollowupSettings = {
  enabled: true,
  sendFrom: '09:00',
  sendUntil: '20:00',
  autoReplyBooking: true,
  companyName: 'LeadFlow',
};

export const sendMessageSchema = z.object({ body: z.string().trim().min(1).max(1000) });
export const simulateInboundSchema = z.object({ body: z.string().trim().min(1).max(1000) });
export const bookSchema = z.object({ startsAt: z.string().datetime() });

// ---------- Phone numbers ----------

/** Calling codes for the countries the demo and most clients use; other numbers must arrive in + form. */
const CALLING_CODES: Record<string, string> = {
  US: '1', CA: '1', GB: '44', IE: '353', DE: '49', AT: '43', CH: '41', FR: '33', NL: '31', BE: '32', ES: '34', IT: '39', PT: '351',
  SE: '46', NO: '47', DK: '45', FI: '358', PL: '48', IN: '91', BD: '880', PK: '92', AE: '971', SA: '966', SG: '65', AU: '61',
  NZ: '64', BR: '55', MX: '52', ZA: '27', NG: '234', JP: '81',
};

/**
 * E.164 form of a phone number, or null when it can't be made one. `+` and `00` prefixes are
 * international; otherwise the lead's country supplies the calling code (leading 0 dropped).
 */
export function normalizePhone(raw: string | null | undefined, country?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/[a-z]/i.test(trimmed.replace(/ext\.?.*$/i, ''))) return null;
  let digits = trimmed.replace(/ext\.?.*$/i, '').replace(/[^\d+]/g, '');
  if (digits.startsWith('00')) digits = `+${digits.slice(2)}`;
  if (!digits.startsWith('+')) {
    const code = country ? CALLING_CODES[country.toUpperCase()] : undefined;
    if (!code) return null;
    digits = `+${code}${digits.replace(/^0+/, '')}`;
  }
  digits = `+${digits.slice(1).replace(/\+/g, '')}`;
  return /^\+[1-9]\d{7,14}$/.test(digits) ? digits : null;
}

// ---------- Time zones and send windows ----------

/** A representative time zone per country (the lead's local daytime is what matters). */
const COUNTRY_TZ: Record<string, string> = {
  US: 'America/New_York', CA: 'America/Toronto', GB: 'Europe/London', IE: 'Europe/Dublin', DE: 'Europe/Berlin', AT: 'Europe/Vienna',
  CH: 'Europe/Zurich', FR: 'Europe/Paris', NL: 'Europe/Amsterdam', BE: 'Europe/Brussels', ES: 'Europe/Madrid', IT: 'Europe/Rome',
  PT: 'Europe/Lisbon', SE: 'Europe/Stockholm', NO: 'Europe/Oslo', DK: 'Europe/Copenhagen', FI: 'Europe/Helsinki', PL: 'Europe/Warsaw',
  IN: 'Asia/Kolkata', BD: 'Asia/Dhaka', PK: 'Asia/Karachi', AE: 'Asia/Dubai', SA: 'Asia/Riyadh', SG: 'Asia/Singapore',
  AU: 'Australia/Sydney', NZ: 'Pacific/Auckland', BR: 'America/Sao_Paulo', MX: 'America/Mexico_City', ZA: 'Africa/Johannesburg',
  NG: 'Africa/Lagos', JP: 'Asia/Tokyo',
};

export function timezoneForCountry(country: string | null | undefined): string | null {
  return country ? (COUNTRY_TZ[country.toUpperCase()] ?? null) : null;
}

/** Wall-clock parts of `date` in `tz`. */
export function zonedParts(date: Date, tz: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  const weekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.weekday!) + 1;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    /** ISO weekday, 1 = Monday. */
    weekday,
  };
}

/** The UTC instant at which the wall clock in `tz` shows `y-m-d hh:mm`. */
export function zonedTimeToUtc(y: number, m: number, d: number, hh: number, mm: number, tz: string): Date {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  // Two passes handle the offset changing between the guess and the answer (DST edges).
  let t = guess;
  for (let i = 0; i < 2; i++) {
    const p = zonedParts(new Date(t), tz);
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    t += guess - shown;
  }
  return new Date(t);
}

const minutesOf = (hhmmValue: string) => Number(hhmmValue.slice(0, 2)) * 60 + Number(hhmmValue.slice(3, 5));

/**
 * `now` if it falls inside the daily send window in `tz`, otherwise the start of the next
 * window. Windows that cross midnight (e.g. 20:00–02:00) are not supported; from < until.
 */
export function nextSendTime(now: Date, tz: string, sendFrom: string, sendUntil: string): Date {
  const p = zonedParts(now, tz);
  const current = p.hour * 60 + p.minute;
  const from = minutesOf(sendFrom);
  const until = minutesOf(sendUntil);
  if (current >= from && current < until) return now;
  const dayOffset = current >= until ? 1 : 0;
  const base = new Date(Date.UTC(p.year, p.month - 1, p.day + dayOffset));
  return zonedTimeToUtc(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), Math.floor(from / 60), from % 60, tz);
}

// ---------- Message text ----------

export interface MessageVars {
  firstName: string;
  repName: string;
  company: string;
  bookingLink: string;
}

export function renderTemplate(text: string, vars: MessageVars): string {
  return text.replace(/\{(\w+)\}/g, (all, key: string) => (key in vars ? vars[key as keyof MessageVars] : all)).replace(/[ \t]+\n/g, '\n').trim();
}

/** Words that opt a lead out (carrier conventions plus common languages of the demo markets). */
const OPT_OUT = /^\s*(stop|stopall|unsubscribe|cancel|end|quit|opt[\s-]?out|stopp|abmelden|arrêt|arret|baja)\s*[.!]*\s*$/i;
export const isOptOut = (body: string) => OPT_OUT.test(body);

/** Rules for an AI-written follow-up. Returns the problems found (empty = valid). */
export function validateAiMessage(text: string, bookingLink: string): string[] {
  const problems: string[] = [];
  if (!text.trim()) problems.push('The message is empty');
  if (text.length > 320) problems.push(`The message is ${text.length} characters; the limit is 320`);
  const links = text.match(/https?:\/\/\S+/g) ?? [];
  const booking = links.filter((l) => l.replace(/[).,!?]+$/, '') === bookingLink).length;
  if (booking !== 1) problems.push('The message must contain the booking link exactly once');
  if (links.length !== booking) problems.push('The message must not contain other links');
  if (/\{\w+\}|\[[A-Z ]+\]/.test(text)) problems.push('The message contains an unfilled placeholder');
  if (/[$€£]\s?\d|\b\d+\s?(usd|eur|gbp)\b|\b(guarantee|free trial|discount|% off)\b/i.test(text)) problems.push('The message must not mention prices, discounts or guarantees');
  return problems;
}
