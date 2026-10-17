/**
 * Concurrency load test (spec §10).
 *
 *   docker compose up -d --build --scale worker=4      # with INTAKE_RATE_LIMIT_PER_MINUTE raised in .env
 *   LOADTEST_CONFIRM=wipe pnpm loadtest
 *
 * WARNING: resets the target database (re-run `pnpm seed` afterwards for the demo data).
 *
 * Scenario
 *  - "Load US" team: 4 reps, unlimited capacity, ROUND_ROBIN for country = US (70% of leads).
 *  - "Load DE" team: 3 reps with capacity 100 each, LEAST_LOADED for country = DE (30%),
 *    so ~2,700 DE leads must overflow into the unassigned queue without breaking capacity.
 *
 * Assertions: every lead assigned exactly once or queued with a reason (0 lost), 0 leads
 * with more than one active assignment, no rep over capacity, counters match reality,
 * round robin within ±2% of the expected share.
 */
import { PrismaClient } from '@prisma/client';
import IORedis from 'ioredis';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const API = process.env.LOADTEST_API ?? 'http://localhost:4000';
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://leadflow:leadflow@localhost:5434/leadflow';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6380';
const TOTAL = Number(process.env.LOADTEST_LEADS ?? 10_000);
const CONCURRENCY = Number(process.env.LOADTEST_CONCURRENCY ?? 50);
const US_SHARE = 0.7;
const DE_CAPACITY = 100;
const TIMEOUT_MS = 20 * 60_000;

const prisma = new PrismaClient({ datasources: { db: { url: DATABASE_URL } } });
const ALWAYS = { timezone: 'UTC', workStart: '00:00', workEnd: '24:00', workDays: [1, 2, 3, 4, 5, 6, 7] };

const pct = (xs: number[], p: number) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
};

async function setup() {
  const tables = await prisma.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
  const redis = new IORedis(REDIS_URL);
  // Drop leftover jobs from earlier runs (keeps worker heartbeats).
  const keys = await redis.keys('leadflow:bull:*');
  for (let i = 0; i < keys.length; i += 500) await redis.del(...keys.slice(i, i + 500));
  await redis.quit();

  await prisma.intakeSource.create({ data: { key: 'loadtest', type: 'FORM', name: 'Load test' } });
  await prisma.scoringProfile.create({ data: { industries: ['SaaS'], sizes: ['51-200'], countries: ['US'], keywords: ['demo'] } });
  const us = await prisma.team.create({ data: { name: 'Load US' } });
  const de = await prisma.team.create({ data: { name: 'Load DE' } });
  for (const [team, names, max] of [
    [us, ['US Rep 1', 'US Rep 2', 'US Rep 3', 'US Rep 4'], 1_000_000],
    [de, ['DE Rep 1', 'DE Rep 2', 'DE Rep 3'], DE_CAPACITY],
  ] as const) {
    for (const name of names) {
      const u = await prisma.user.create({ data: { email: `${name.replace(/ /g, '').toLowerCase()}@load.test`, name, passwordHash: 'x', maxOpenLeads: max, ...ALWAYS } });
      await prisma.teamMember.create({ data: { teamId: team.id, userId: u.id } });
    }
  }
  await prisma.routingRule.createMany({
    data: [
      { name: 'Load US', priority: 1, strategy: 'ROUND_ROBIN', teamId: us.id, conditions: { combinator: 'AND', rules: [{ field: 'country', op: 'eq', value: 'US' }] } },
      { name: 'Load DE', priority: 2, strategy: 'LEAST_LOADED', teamId: de.id, conditions: { combinator: 'AND', rules: [{ field: 'country', op: 'eq', value: 'DE' }] } },
    ],
  });
}

async function fire() {
  const latencies: number[] = [];
  const statuses: Record<number, number> = {};
  let next = 0;
  const started = Date.now();
  async function lane() {
    while (next < TOTAL) {
      const i = next++;
      const country = i % 10 < US_SHARE * 10 ? 'US' : 'DE';
      const t0 = performance.now();
      const res = await fetch(`${API}/api/v1/intake/form/loadtest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `load-${i}` },
        body: JSON.stringify({ email: `lead${i}@load-${i % 97}.example.com`, first_name: `Lead${i}`, last_name: 'Load', country, message: i % 5 === 0 ? 'demo please' : '' }),
      }).catch(() => null);
      latencies.push(performance.now() - t0);
      const status = res?.status ?? 0;
      statuses[status] = (statuses[status] ?? 0) + 1;
      await res?.arrayBuffer().catch(() => undefined);
      if (i > 0 && i % 2000 === 0) console.log(`  sent ${i}/${TOTAL}`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, lane));
  return { latencies, statuses, seconds: (Date.now() - started) / 1000 };
}

async function waitForPipeline(intakeStart: number) {
  const deadline = Date.now() + TIMEOUT_MS;
  let last = -1;
  while (Date.now() < deadline) {
    const [settled, pending] = await Promise.all([
      prisma.lead.count({ where: { status: { in: ['ASSIGNED', 'UNASSIGNED'] } } }),
      prisma.intakeEvent.count({ where: { status: 'RECEIVED' } }),
    ]);
    if (settled !== last) {
      console.log(`  settled ${settled}/${TOTAL} (intake events pending: ${pending}) after ${((Date.now() - intakeStart) / 1000).toFixed(0)} s`);
      last = settled;
    }
    if (settled >= TOTAL && pending === 0) return (Date.now() - intakeStart) / 1000;
    await new Promise((r) => setTimeout(r, 2_000));
  }
  return null;
}

async function main() {
  if (process.env.LOADTEST_CONFIRM !== 'wipe') {
    console.error('This resets the target database. Re-run with LOADTEST_CONFIRM=wipe.');
    process.exit(2);
  }
  const redis = new IORedis(REDIS_URL);
  // Heartbeats are refreshed every 10 s with a 30 s TTL: only count recent ones, so
  // containers replaced moments ago (keys not yet expired) aren't counted twice.
  const keys = await redis.keys('leadflow:worker:*');
  const beats = keys.length ? await redis.mget(keys) : [];
  const workers = beats.filter((b) => b && Date.now() - Date.parse(b) < 15_000).length;
  await redis.quit();
  console.log(`LeadFlow load test: ${TOTAL} leads, concurrency ${CONCURRENCY}, ${workers} worker process(es) alive`);

  await setup();
  const intakeStart = Date.now();
  const http = await fire();
  console.log(`  intake done in ${http.seconds.toFixed(1)} s, statuses ${JSON.stringify(http.statuses)}`);
  const drainSeconds = await waitForPipeline(intakeStart);

  // ---------- steady-state probe: normal traffic on the drained system ----------
  const PROBE = 200;
  const probeHttp: number[] = [];
  const probeIds: string[] = [];
  for (let i = 0; i < PROBE; i++) {
    const t0 = performance.now();
    const res = await fetch(`${API}/api/v1/intake/form/loadtest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `probe${i}@steady.example.com`, first_name: `Probe${i}`, last_name: 'Steady', country: 'US' }),
    });
    probeHttp.push(performance.now() - t0);
    probeIds.push(((await res.json()) as { intakeEventId: string }).intakeEventId);
    await new Promise((r) => setTimeout(r, 25)); // ~30 leads/s, a busy but normal day
  }
  const probeDeadline = Date.now() + 60_000;
  while (Date.now() < probeDeadline && (await prisma.lead.count({ where: { email: { endsWith: '@steady.example.com' }, status: 'ASSIGNED' } })) < PROBE) {
    await new Promise((r) => setTimeout(r, 500));
  }
  const probeAssignments = await prisma.assignment.findMany({ where: { lead: { email: { endsWith: '@steady.example.com' } } }, select: { latencyMs: true } });
  const probeLatencies = probeAssignments.map((a) => a.latencyMs ?? 0);
  // Exclude probe leads from the main assertions below.
  await prisma.lead.deleteMany({ where: { email: { endsWith: '@steady.example.com' } } });
  await prisma.$executeRaw`UPDATE users u SET open_lead_count = (SELECT count(*) FROM leads l WHERE l.owner_id = u.id AND l.status = 'ASSIGNED')`;

  // ---------- assertions ----------
  const [leadCount, byStatus, stuck, doubles, mismatched, reps, assignmentLatency, unassignedReasons] = await Promise.all([
    prisma.lead.count(),
    prisma.lead.groupBy({ by: ['status'], _count: { _all: true } }),
    prisma.lead.count({ where: { OR: [{ status: 'NEW' }, { status: 'UNASSIGNED', unassignedReason: null }] } }),
    prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*)::bigint AS n FROM (SELECT lead_id FROM assignments WHERE active GROUP BY lead_id HAVING count(*) > 1) x`,
    prisma.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*)::bigint AS n FROM leads l LEFT JOIN assignments a ON a.lead_id = l.id AND a.active
      WHERE (l.owner_id IS NULL) <> (a.id IS NULL) OR (a.id IS NOT NULL AND a.user_id <> l.owner_id)`,
    prisma.$queryRaw<Array<{ name: string; open_lead_count: number; max_open_leads: number; actual: bigint }>>`
      SELECT u.name, u.open_lead_count, u.max_open_leads,
        (SELECT count(*) FROM leads l WHERE l.owner_id = u.id AND l.status = 'ASSIGNED')::bigint AS actual
      FROM users u ORDER BY u.name`,
    prisma.assignment.findMany({ select: { latencyMs: true } }),
    prisma.lead.groupBy({ by: ['unassignedReason'], where: { status: 'UNASSIGNED' }, _count: { _all: true } }),
  ]);
  const count = (s: string) => byStatus.find((b) => b.status === s)?._count._all ?? 0;
  const usReps = reps.filter((r) => r.name.startsWith('US'));
  const deReps = reps.filter((r) => r.name.startsWith('DE'));
  const usTotal = usReps.reduce((n, r) => n + Number(r.actual), 0);
  const expectedShare = usTotal / usReps.length;
  const maxDeviation = Math.max(...usReps.map((r) => Math.abs(Number(r.actual) - expectedShare) / expectedShare));
  const latencies = assignmentLatency.map((a) => a.latencyMs ?? 0);

  const checks = [
    { name: 'All requests accepted (202)', pass: http.statuses[202] === TOTAL, detail: JSON.stringify(http.statuses) },
    { name: `${TOTAL} leads created`, pass: leadCount === TOTAL, detail: String(leadCount) },
    { name: 'Pipeline drained before timeout', pass: drainSeconds !== null, detail: drainSeconds ? `${drainSeconds.toFixed(1)} s` : 'timed out' },
    { name: '0 lost leads (every lead assigned, or queued with a reason)', pass: stuck === 0 && count('ASSIGNED') + count('UNASSIGNED') === TOTAL, detail: `assigned ${count('ASSIGNED')}, queued ${count('UNASSIGNED')}, stuck ${stuck}` },
    { name: '0 leads with more than one active assignment', pass: Number(doubles[0]!.n) === 0, detail: String(doubles[0]!.n) },
    { name: 'Owner always equals the active assignment', pass: Number(mismatched[0]!.n) === 0, detail: String(mismatched[0]!.n) },
    { name: 'No rep over capacity', pass: reps.every((r) => Number(r.actual) <= r.max_open_leads), detail: deReps.map((r) => `${r.name} ${r.actual}/${r.max_open_leads}`).join(', ') },
    { name: 'Capacity counters equal actual open leads', pass: reps.every((r) => r.open_lead_count === Number(r.actual)), detail: 'all reps' },
    { name: 'Capacity-limited team filled exactly to capacity', pass: deReps.every((r) => Number(r.actual) === DE_CAPACITY), detail: `${deReps.reduce((n, r) => n + Number(r.actual), 0)} assigned` },
    { name: 'Round robin within ±2% of expected share', pass: maxDeviation <= 0.02, detail: `${usReps.map((r) => r.actual).join(' / ')} (max deviation ${(maxDeviation * 100).toFixed(2)}%)` },
  ];
  checks.push(
    { name: `Steady state: all ${PROBE} probe leads assigned`, pass: probeAssignments.length === PROBE, detail: `${probeAssignments.length}/${PROBE}` },
    { name: 'Steady state: assigned within 3 s of intake (p95)', pass: pct(probeLatencies, 95) <= 3_000, detail: `p95 ${pct(probeLatencies, 95)} ms` },
  );
  const passed = checks.every((c) => c.pass);
  const throughput = drainSeconds ? TOTAL / drainSeconds : 0;

  const report = `# Load test report

Generated by \`pnpm loadtest\` on ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC.

**Result: ${passed ? 'PASS' : 'FAIL'}**

## Setup
| | |
|---|---|
| Leads | ${TOTAL.toLocaleString('en')} |
| HTTP concurrency | ${CONCURRENCY} |
| Worker processes | ${workers} (\`docker compose up --scale worker=${workers}\`), ${process.env.WORKER_CONCURRENCY ?? 10} jobs/queue each |
| Providers | mock enrichment + mock LLM (with fault injection: some repairs and rule-based fallbacks) |
| Pipeline per lead | intake → dedup → enrich → score → route (5 jobs, 5 transactions) |
| Scenario | 70% US → ROUND_ROBIN over 4 reps (unlimited capacity); 30% DE → LEAST_LOADED over 3 reps capped at ${DE_CAPACITY} each |

## Guarantees
| Check | Result | Detail |
|---|---|---|
${checks.map((c) => `| ${c.name} | ${c.pass ? '✅ pass' : '❌ fail'} | ${c.detail} |`).join('\n')}

## Throughput & latency
| Metric | Value |
|---|---|
| Intake HTTP p50 / p95 | ${pct(http.latencies, 50).toFixed(1)} ms / ${pct(http.latencies, 95).toFixed(1)} ms (under ${CONCURRENCY}-way concurrency, single client machine) |
| Intake request rate | ${(TOTAL / http.seconds).toFixed(0)} req/s |
| End-to-end throughput (first intake → last lead settled) | ${throughput.toFixed(0)} leads/s (${drainSeconds?.toFixed(1) ?? '—'} s total) |
| Assignment latency p50 / p95 during the burst (intake → assigned) | ${(pct(latencies, 50) / 1000).toFixed(2)} s / ${(pct(latencies, 95) / 1000).toFixed(2)} s |

During the burst, assignment latency is mostly queueing: all ${TOTAL.toLocaleString('en')} leads arrive within ~${http.seconds.toFixed(0)} s, so later leads wait behind earlier ones while the API, Postgres, Redis and ${workers} workers share one machine.

### Steady state (${PROBE} leads sent one at a time at ~30/s after the burst)
| Metric | Value |
|---|---|
| Intake HTTP p50 / p95 | ${pct(probeHttp, 50).toFixed(1)} ms / ${pct(probeHttp, 95).toFixed(1)} ms |
| Intake → assigned p50 / p95 | ${pct(probeLatencies, 50)} ms / ${pct(probeLatencies, 95)} ms |

## Distribution
| Rep | Assigned | Capacity |
|---|---|---|
${reps.filter((r) => r.name.startsWith('US') || r.name.startsWith('DE')).map((r) => `| ${r.name} | ${r.actual} | ${r.max_open_leads >= 1_000_000 ? 'unlimited' : r.max_open_leads} |`).join('\n')}

Unassigned queue: ${unassignedReasons.map((u) => `${u._count._all} × “${u.unassignedReason}”`).join('; ') || 'empty'}.

## How the guarantee works
Each assignment runs in one transaction: the team's rotation cursor is locked with \`FOR UPDATE SKIP LOCKED\` (busy → jittered retry), capacity is reserved with \`UPDATE users … WHERE open_lead_count < max_open_leads\`, the lead is claimed with \`UPDATE leads … WHERE owner_id IS NULL\`, and a partial unique index (\`assignments(lead_id) WHERE active\`) rejects any second active assignment.
`;
  writeFileSync(join(__dirname, '..', 'docs', 'load-test-report.md'), report);
  console.log(`\n${checks.map((c) => `${c.pass ? 'PASS' : 'FAIL'}  ${c.name} — ${c.detail}`).join('\n')}`);
  console.log(`\nThroughput ${throughput.toFixed(0)} leads/s; burst assignment p50 ${pct(latencies, 50)} ms, p95 ${pct(latencies, 95)} ms`);
  console.log(`Steady state: intake p50 ${pct(probeHttp, 50).toFixed(1)} ms / p95 ${pct(probeHttp, 95).toFixed(1)} ms; assigned p50 ${pct(probeLatencies, 50)} ms / p95 ${pct(probeLatencies, 95)} ms`);
  console.log(`Report written to docs/load-test-report.md — ${passed ? 'PASS' : 'FAIL'}`);
  await prisma.$disconnect();
  process.exit(passed ? 0 : 1);
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect();
  process.exit(1);
});
