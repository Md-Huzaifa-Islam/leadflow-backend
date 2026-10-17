import { randomUUID } from 'node:crypto';
import { FIRST_NAMES, LAST_NAMES, MESSAGES, TITLES } from '../seed/demo-data';
import { MOCK_COMPANIES } from '../shared';

/**
 * Demo traffic (spec §9): posts a realistic lead to the public intake every 2 s.
 *
 *   pnpm simulate                       # inside the api container, forever
 *   pnpm simulate -- --count 20 --interval 500
 *   API_URL=http://localhost:4000 pnpm exec ts-node --transpile-only src/scripts/simulate.ts
 *
 * Every lead goes through the real pipeline: intake → dedup → enrich → score → route.
 */
const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
};
const apiUrl = (process.env.API_URL ?? `http://localhost:${process.env.PORT ?? 4000}`).replace(/\/$/, '');
const count = Number(arg('count', '0')); // 0 = until stopped
const intervalMs = Number(arg('interval', '2000'));
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(Math.random() * xs.length)]!;

function lead() {
  const company = pick(MOCK_COMPANIES);
  const first = pick(FIRST_NAMES);
  const last = pick(LAST_NAMES);
  const local = `${first}.${last}`.toLowerCase().normalize('NFKD').replace(/[^a-z.]/g, '');
  const webhook = Math.random() < 0.25;
  const email = `${local}.${randomUUID().slice(0, 4)}@${company.domain}`;
  const message = pick(MESSAGES);
  const title = pick(TITLES);
  return webhook
    ? { path: 'webhook/partner-webhook', body: { contact: { email, first_name: first, last_name: last, job_title: title }, company: { name: company.companyName }, notes: message }, email }
    : { path: `form/${Math.random() < 0.3 ? 'demo-request' : 'website'}`, body: { email, first_name: first, last_name: last, title, company: company.companyName, message }, email };
}

async function main() {
  console.log(`Posting a lead every ${intervalMs} ms to ${apiUrl}${count ? ` (${count} leads)` : ' (Ctrl+C to stop)'}`);
  for (let sent = 0; !count || sent < count; sent++) {
    const l = lead();
    try {
      const res = await fetch(`${apiUrl}/api/v1/intake/${l.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() },
        body: JSON.stringify(l.body),
      });
      console.log(`${new Date().toISOString()}  ${res.status}  ${l.path.padEnd(26)} ${l.email}`);
    } catch (err) {
      console.error(`Request failed: ${(err as Error).message}`);
    }
    if (!count || sent + 1 < count) await new Promise((r) => setTimeout(r, intervalMs));
  }
}

void main();
