const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

export const FREE_EMAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'live.com', 'icloud.com',
  'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'gmx.de', 'web.de', 'mail.com', 'yandex.com',
]);

/**
 * Canonical form used for de-duplication:
 * - trims and lowercases;
 * - for Gmail, drops `+tags` and dots in the local part and maps googlemail.com → gmail.com
 *   (Gmail ignores both, so `Jane.Doe+promo@gmail.com` and `janedoe@gmail.com` are the same inbox).
 * Other providers keep their local part, since `+` and `.` can be significant there.
 */
export function normalizeEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  const at = email.lastIndexOf('@');
  if (at <= 0) return email;
  let local = email.slice(0, at);
  let domain = email.slice(at + 1);
  if (GMAIL_DOMAINS.has(domain)) {
    local = local.split('+')[0]!.replace(/\./g, '');
    domain = 'gmail.com';
  }
  return `${local}@${domain}`;
}

export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf('@');
  return at > 0 ? email.slice(at + 1).trim().toLowerCase() : null;
}

/** Company domain, or null for free mailbox providers. */
export function companyDomain(email: string): string | null {
  const domain = emailDomain(email);
  return domain && !FREE_EMAIL_DOMAINS.has(domain) ? domain : null;
}

/** Lowercased, accent-free, single-spaced name part for the domain + name dedup match. */
export function normalizeName(name: string | null | undefined): string {
  return (name ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}
