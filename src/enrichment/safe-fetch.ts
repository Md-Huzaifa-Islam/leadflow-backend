import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const PRIVATE_V4 = [/^10\./, /^127\./, /^169\.254\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^0\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];

export function isPublicAddress(ip: string): boolean {
  if (isIP(ip) === 4) return !PRIVATE_V4.some((re) => re.test(ip));
  const v6 = ip.toLowerCase();
  return !(v6 === '::1' || v6 === '::' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe80') || v6.startsWith('::ffff:'));
}

/**
 * Fetches a company homepage for enrichment. The domain comes from an untrusted email
 * address, so this guards against SSRF: HTTPS only, every resolved address must be
 * public, no redirects, a short timeout and a size cap.
 */
export async function fetchHomepageText(domain: string, maxBytes = 200_000): Promise<{ title: string | null; text: string } | null> {
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) return null;
  const addresses = await lookup(domain, { all: true }).catch(() => []);
  if (addresses.length === 0 || !addresses.every((a) => isPublicAddress(a.address))) return null;
  const res = await fetch(`https://${domain}/`, { redirect: 'manual', signal: AbortSignal.timeout(5_000), headers: { 'User-Agent': 'LeadFlowBot/1.0' } }).catch(() => null);
  if (!res?.ok || !res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  await reader.cancel().catch(() => undefined);
  const html = Buffer.concat(chunks).toString('utf8');
  const title = html.match(/<title[^>]*>([^<]{1,200})<\/title>/i)?.[1]?.trim() ?? null;
  const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 4_000);
  return { title, text };
}
