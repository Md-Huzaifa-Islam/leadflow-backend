import type { MappableField } from '../shared';

/** Reads `a.b.0.c` style paths from a JSON payload. */
export function getPath(payload: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => {
    if (acc === null || acc === undefined) return undefined;
    if (Array.isArray(acc) && /^\d+$/.test(key)) return acc[Number(key)];
    return typeof acc === 'object' ? (acc as Record<string, unknown>)[key] : undefined;
  }, payload);
}

const ALIASES: Record<MappableField, string[]> = {
  email: ['email', 'email_address', 'emailAddress', 'work_email'],
  firstName: ['firstName', 'first_name', 'firstname', 'given_name'],
  lastName: ['lastName', 'last_name', 'lastname', 'family_name', 'surname'],
  phone: ['phone', 'phone_number', 'phoneNumber', 'mobile'],
  title: ['title', 'job_title', 'jobTitle', 'role'],
  companyName: ['companyName', 'company', 'company_name', 'organization'],
  message: ['message', 'comments', 'notes', 'description'],
  country: ['country', 'country_code', 'countryCode'],
  messagingConsent: ['messagingConsent', 'messaging_consent', 'sms_consent', 'smsConsent', 'whatsapp_consent', 'whatsappConsent', 'consent'],
};

const str = (v: unknown) => (v === null || v === undefined ? undefined : typeof v === 'object' ? undefined : String(v));

/**
 * Turns a raw payload into lead fields. Explicit `fieldMap` paths win (webhook/CSV
 * sources); otherwise common aliases are recognised (form posts), and a single `name`
 * field is split into first/last name.
 */
export function mapPayload(payload: Record<string, unknown>, fieldMap: Partial<Record<MappableField, string>> = {}) {
  const out: Partial<Record<MappableField, string>> = {};
  for (const field of Object.keys(ALIASES) as MappableField[]) {
    const path = fieldMap[field];
    const value = path ? getPath(payload, path) : ALIASES[field].map((a) => payload[a]).find((v) => v !== undefined && v !== '');
    const s = str(value);
    if (s !== undefined) out[field] = s;
  }
  const fullName = str(payload.name ?? payload.full_name ?? payload.fullName);
  if (fullName && !out.firstName && !out.lastName) {
    const [first, ...rest] = fullName.trim().split(/\s+/);
    out.firstName = first;
    if (rest.length) out.lastName = rest.join(' ');
  }
  return out;
}
