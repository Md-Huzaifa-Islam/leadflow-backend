import { z } from 'zod';

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null));

/** A lead as accepted from any intake channel, after field mapping. */
export const leadInputSchema = z.object({
  email: z.string().trim().email('A valid email is required').max(254),
  firstName: optionalText(80),
  lastName: optionalText(80),
  phone: optionalText(40),
  title: optionalText(120),
  companyName: optionalText(160),
  message: optionalText(2000),
  country: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{2}$/, 'Use a 2-letter country code')
    .transform((v) => v.toUpperCase())
    .optional()
    .nullable(),
  /** Agreed to SMS / WhatsApp contact (checkbox on the form, or a mapped field). */
  messagingConsent: z
    .union([z.boolean(), z.string()])
    .optional()
    .nullable()
    .transform((v) => v === true || (typeof v === 'string' && ['true', '1', 'yes', 'y', 'on', 'checked'].includes(v.trim().toLowerCase()))),
});
export type LeadInput = z.infer<typeof leadInputSchema>;

/** Lead fields a webhook source or CSV import can map onto. */
export const MAPPABLE_FIELDS = ['email', 'firstName', 'lastName', 'phone', 'title', 'companyName', 'message', 'country', 'messagingConsent'] as const;
export type MappableField = (typeof MAPPABLE_FIELDS)[number];
export const fieldMapSchema = z.record(z.enum(MAPPABLE_FIELDS), z.string().min(1).max(200));
