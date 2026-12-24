import { Prisma, PrismaClient, type LeadStage, type Strategy } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { hashPassword } from '../auth/password';
import { mockEnrich } from '../enrichment/mock-enrichment';
import { leastLoaded, roundRobin, territory, weighted, type Candidate, type Pick } from '../routing/strategies';
import { describeGroup, evaluateGroup, MOCK_COMPANIES, normalizeEmail, ruleBasedScore, STAGE_TO_CRM } from '../shared';
import {
  DEMO_PASSWORD, FIRST_NAMES, FREE_DOMAINS, ICP, LAST_NAMES, MESSAGES, REPS, RULES, SOURCES, TITLES, UNKNOWN_DOMAINS,
} from './demo-data';

/**
 * Demo data (spec §9). Historical leads are produced with the same enrichment, scoring,
 * rule evaluation and strategy code as live traffic, so explanations and analytics are
 * realistic. Resets all application tables first, so it is safe to re-run.
 */
const prisma = new PrismaClient();

let seed = 2026;
const rand = () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
  return seed / 2 ** 31;
};
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const between = (min: number, max: number) => Math.floor(min + rand() * (max - min + 1));
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

async function reset() {
  const tables = await prisma.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
}

async function main() {
  console.log('Seeding LeadFlow demo data...');
  await reset();
  const passwordHash = await hashPassword(DEMO_PASSWORD);

  // ---------- users & teams ----------
  await prisma.user.createMany({
    data: [
      { email: 'admin@leadflow.dev', name: 'Alex Admin', role: 'ADMIN', passwordHash, maxOpenLeads: 0 },
      { email: 'manager@leadflow.dev', name: 'Morgan Manager', role: 'MANAGER', passwordHash, maxOpenLeads: 0 },
    ],
  });
  const reps = new Map<string, { id: string; name: string; team: string; weight: number; maxOpenLeads: number; open: number }>();
  for (const r of REPS) {
    const user = await prisma.user.create({
      data: {
        email: `${r.key}@leadflow.dev`,
        name: r.name,
        role: 'REP',
        passwordHash,
        timezone: r.timezone,
        weight: r.weight,
        maxOpenLeads: r.maxOpenLeads,
        workStart: '06:00',
        workEnd: '22:00',
        workDays: [1, 2, 3, 4, 5, 6, 7],
      },
    });
    reps.set(r.key, { id: user.id, name: r.name, team: r.team, weight: r.weight, maxOpenLeads: r.maxOpenLeads, open: 0 });
  }
  const teams = new Map<string, string>();
  for (const name of ['EU Sales', 'US Sales']) {
    const team = await prisma.team.create({ data: { name } });
    teams.set(name, team.id);
    await prisma.teamMember.createMany({
      data: [...reps.values()].filter((r) => r.team === name).map((r) => ({ teamId: team.id, userId: r.id })),
    });
  }

  // ---------- rules, sources, ICP ----------
  const rules = [];
  for (const r of RULES) {
    const territories = r.territories
      ? Object.fromEntries(Object.entries(r.territories).map(([country, key]) => [country, reps.get(key)!.id]))
      : undefined;
    const created = await prisma.routingRule.create({
      data: {
        name: r.name,
        priority: r.priority,
        strategy: r.strategy,
        teamId: teams.get(r.team)!,
        conditions: r.conditions as unknown as Prisma.InputJsonValue,
        territories: territories ?? Prisma.JsonNull,
      },
    });
    rules.push({ ...r, id: created.id, teamId: created.teamId, territoryMap: territories ?? {} });
  }
  const sources = new Map<string, string>();
  for (const s of SOURCES) {
    const created = await prisma.intakeSource.create({ data: s });
    sources.set(s.key, created.id);
  }
  await prisma.scoringProfile.create({ data: { ...ICP, promptVersion: 'v1' } });

  // ---------- 300 historical leads over 30 days ----------
  const now = Date.now();
  const cursors = new Map<string, { last: string | null; state: Record<string, unknown> }>(
    [...teams.values()].map((id) => [id, { last: null, state: {} }]),
  );
  const leads: Prisma.LeadCreateManyInput[] = [];
  const assignments: Prisma.AssignmentCreateManyInput[] = [];
  const activities: Prisma.ActivityCreateManyInput[] = [];
  const attempts: Prisma.ScoreAttemptCreateManyInput[] = [];
  const events: Prisma.IntakeEventCreateManyInput[] = [];
  const contacts: Prisma.MockCrmContactCreateManyInput[] = [];
  const syncLogs: Prisma.CrmSyncLogCreateManyInput[] = [];
  const seen = new Set<string>();
  const sourceKeys = ['website', 'website', 'website', 'website', 'demo-request', 'demo-request', 'partner-webhook', 'partner-webhook', 'csv-import'];
  const createdTimes = Array.from({ length: 300 }, () => now - Math.floor(rand() * 30 * DAY)).sort((a, b) => a - b);

  for (const createdMs of createdTimes) {
    const first = pick(FIRST_NAMES);
    const last = pick(LAST_NAMES);
    const roll = rand();
    const domain = roll < 0.7 ? pick(MOCK_COMPANIES).domain : roll < 0.85 ? pick(UNKNOWN_DOMAINS) : pick(FREE_DOMAINS);
    let email = `${first}.${last}`.toLowerCase().normalize('NFKD').replace(/[^\x20-\x7e]/g, '') + `@${domain}`;
    for (let n = 2; seen.has(normalizeEmail(email)); n++) email = email.replace('@', `${n}@`);
    seen.add(normalizeEmail(email));

    const source = pick(sourceKeys);
    const title = pick(TITLES);
    const message = pick(MESSAGES);
    const enrichment = mockEnrich(email);
    const country = enrichment.country ?? (rand() < 0.5 ? pick(['US', 'CA']) : pick(['DE', 'FR', 'GB']));
    const base = { email, firstName: first, lastName: last, title, message, source, ...enrichment, country };
    const score = ruleBasedScore(base, ICP);

    const leadId = randomUUID();
    const correlationId = randomUUID();
    const createdAt = new Date(createdMs);
    const enrichedAt = new Date(createdMs + between(150, 600));
    const scoredAt = new Date(enrichedAt.getTime() + between(200, 1200));
    const subject = { ...base, tier: score.tier, score: score.score };
    const rule = rules.find((r) => evaluateGroup(r.conditions, subject))!;

    // Choose a rep exactly as the live engine does (strategy order, then capacity).
    const cursor = cursors.get(rule.teamId)!;
    const candidates: Candidate[] = [...reps.values()]
      .filter((r) => r.team === rule.team)
      .map((r) => ({ id: r.id, name: r.name, weight: r.weight, openLeadCount: r.open, maxOpenLeads: r.maxOpenLeads }));
    const p: Pick =
      rule.strategy === 'ROUND_ROBIN'
        ? roundRobin(candidates, cursor.last)
        : rule.strategy === 'WEIGHTED'
          ? weighted(candidates, cursor.state)
          : rule.strategy === 'LEAST_LOADED'
            ? leastLoaded(candidates)
            : territory(candidates, rule.territoryMap, country, cursor.last);
    const chosen = p.order.find((c) => c.openLeadCount < c.maxOpenLeads);

    events.push({
      id: randomUUID(),
      sourceId: sources.get(source)!,
      rawPayload: { email, first_name: first, last_name: last, title, message },
      leadId,
      status: 'PROCESSED',
      correlationId,
      createdAt,
      processedAt: scoredAt,
    });
    activities.push(
      { leadId, type: 'CREATED', payload: { source }, createdAt },
      { leadId, type: 'ENRICHED', payload: { provider: 'mock', ...enrichment }, createdAt: enrichedAt },
    );

    // Score attempts: most valid first time; some repaired; a few fell back to rules.
    const r = rand();
    const scoreBase = { leadId, model: 'mock-scorer-1', promptVersion: 'v1', tokensIn: between(350, 520), tokensOut: between(60, 110) };
    if (r < 0.08) {
      attempts.push(
        { ...scoreBase, provider: 'mock', attempt: 1, rawOutput: '{"score": 81, "tier": "hot", reasons: [', valid: false, error: 'Unexpected token in JSON', latencyMs: between(120, 300), createdAt: enrichedAt },
        { ...scoreBase, provider: 'mock', attempt: 2, rawOutput: JSON.stringify(score), valid: true, latencyMs: between(120, 300), createdAt: scoredAt },
      );
    } else if (r < 0.11) {
      for (const attempt of [1, 2, 3]) {
        attempts.push({ ...scoreBase, provider: 'mock', attempt, rawOutput: '{"score": "very high"}', valid: false, error: 'score: Expected number, received string', latencyMs: between(120, 300), createdAt: enrichedAt });
      }
      attempts.push({ ...scoreBase, provider: 'rules', model: 'rule-based', attempt: 4, rawOutput: JSON.stringify(score), valid: true, tokensIn: 0, tokensOut: 0, latencyMs: 1, createdAt: scoredAt });
    } else {
      attempts.push({ ...scoreBase, provider: 'mock', attempt: 1, rawOutput: JSON.stringify(score), valid: true, latencyMs: between(120, 300), createdAt: scoredAt });
    }
    activities.push({ leadId, type: 'SCORED', payload: { score: score.score, tier: score.tier, provider: r < 0.11 && r >= 0.08 ? 'rules' : 'mock' }, createdAt: scoredAt });

    const lead: Prisma.LeadCreateManyInput = {
      id: leadId,
      email,
      emailNormalized: normalizeEmail(email),
      firstName: first,
      lastName: last,
      title,
      message: message || null,
      // Fictional range (555-0100…0199); the mock provider fails 0100-0109 and 0199 on purpose.
      phone: rand() < 0.6 ? `+1 415 555 01${between(10, 98)}` : null,
      source,
      sourceId: sources.get(source)!,
      ...enrichment,
      country,
      score: score.score,
      tier: score.tier,
      scoreReasons: score.reasons,
      nextAction: score.suggestedNextAction,
      correlationId,
      enrichedAt,
      scoredAt,
      createdAt,
    };

    // A few overnight arrivals found nobody on shift and wait in the unassigned queue.
    const offHours = rand() < 0.02;
    if (!chosen || offHours) {
      const reason = offHours ? `No ${rule.team} rep within working hours` : `All ${rule.team} reps are at capacity`;
      leads.push({ ...lead, status: 'UNASSIGNED', unassignedReason: reason });
      activities.push({ leadId, type: 'UNASSIGNED', payload: { reason, ruleId: rule.id }, createdAt: scoredAt });
      continue;
    }

    const latencyMs = between(700, 2600);
    const assignedAt = new Date(createdMs + latencyMs);
    const explanation = `Rule '${rule.name}' (${describeGroup(rule.conditions)}) → ${p.reason(chosen)}`;
    cursor.last = chosen.id;
    if (p.state) cursor.state = p.state;

    // Older leads have progressed further through the pipeline.
    const ageDays = (now - createdMs) / DAY;
    const stagePath: LeadStage[] = ['NEW', 'CONTACTED', 'QUALIFIED', 'PROPOSAL'];
    let steps = ageDays < 0.5 ? (rand() < 0.4 ? 1 : 0) : Math.min(3, Math.floor(rand() * (1 + ageDays / 4)));
    if (score.tier === 'HOT' && ageDays > 0.2) steps = Math.max(steps, 1);
    let stage: LeadStage = stagePath[steps]!;
    if (ageDays > 6 && rand() < 0.35) stage = rand() < (score.tier === 'COLD' ? 0.15 : 0.45) ? 'WON' : 'LOST';
    const closed = stage === 'WON' || stage === 'LOST';
    const rep = [...reps.values()].find((x) => x.id === chosen.id)!;
    if (!closed) rep.open++;

    const speed = score.tier === 'HOT' ? between(2, 25) : score.tier === 'WARM' ? between(10, 180) : between(30, 720);
    const firstContactedAt = stage !== 'NEW' ? new Date(assignedAt.getTime() + speed * MINUTE) : null;
    leads.push({
      ...lead,
      status: closed ? 'CLOSED' : 'ASSIGNED',
      stage,
      ownerId: chosen.id,
      assignedAt,
      firstContactedAt,
      closedAt: closed ? new Date(Math.min(now, createdMs + between(3, 20) * DAY)) : null,
    });
    assignments.push({ leadId, userId: chosen.id, ruleId: rule.id, teamId: rule.teamId, strategy: rule.strategy as Strategy, explanation, latencyMs, createdAt: assignedAt });
    activities.push({ leadId, type: 'ASSIGNED', payload: { userId: chosen.id, repName: chosen.name, ruleId: rule.id, explanation }, createdAt: assignedAt });

    let t = firstContactedAt?.getTime() ?? assignedAt.getTime();
    if (firstContactedAt) activities.push({ leadId, actorId: chosen.id, type: 'CALL', payload: { note: 'Intro call' }, createdAt: firstContactedAt });
    for (let s = 1; s <= steps; s++) {
      activities.push({ leadId, actorId: chosen.id, type: 'STAGE_CHANGED', payload: { from: stagePath[s - 1], to: stagePath[s] }, createdAt: new Date(t) });
      t += between(1, 3) * DAY;
    }
    if (closed) activities.push({ leadId, actorId: chosen.id, type: 'STAGE_CHANGED', payload: { from: stagePath[steps], to: stage }, createdAt: new Date(Math.min(now, t)) });

    if (['QUALIFIED', 'PROPOSAL', 'WON'].includes(stage) || score.tier === 'HOT') {
      const contactId = randomUUID();
      contacts.push({ id: contactId, email, firstName: first, lastName: last, company: enrichment.companyName, ...STAGE_TO_CRM[stage], ownerEmail: `${REPS.find((x) => x.name === chosen.name)!.key}@leadflow.dev`, leadScore: score.score, createdAt: assignedAt, updatedAt: new Date(assignedAt.getTime() + 1500) });
      syncLogs.push({ leadId, direction: 'PUSH', provider: 'mock', status: 'SUCCESS', externalId: contactId, detail: { stage }, createdAt: new Date(assignedAt.getTime() + 1500) });
      lead.crmExternalId = contactId;
      leads[leads.length - 1]!.crmExternalId = contactId;
    }
  }

  const followup = await followupHistory(leads, now);

  await prisma.lead.createMany({ data: leads });
  await prisma.assignment.createMany({ data: assignments });
  await prisma.activity.createMany({ data: activities });
  await prisma.scoreAttempt.createMany({ data: attempts });
  await prisma.intakeEvent.createMany({ data: events });
  await prisma.mockCrmContact.createMany({ data: contacts });
  await prisma.crmSyncLog.createMany({ data: syncLogs });
  await prisma.enrollment.createMany({ data: followup.enrollments });
  await prisma.message.createMany({ data: followup.messages });
  await prisma.meeting.createMany({ data: followup.meetings });
  await prisma.activity.createMany({ data: followup.activities });

  // Persist rotation state and recompute open-lead counters from the data itself.
  for (const [teamId, c] of cursors) {
    await prisma.rotationCursor.create({ data: { teamId, lastAssignedUserId: c.last, state: c.state as Prisma.InputJsonValue } });
  }
  // The CRM pull starts from now, so it only applies changes made after seeding.
  await prisma.setting.create({ data: { key: 'crmLastPullAt', value: new Date().toISOString() } });
  await prisma.$executeRaw`
    UPDATE users u SET open_lead_count = (SELECT count(*) FROM leads l WHERE l.owner_id = u.id AND l.status = 'ASSIGNED')`;

  const byStatus = await prisma.lead.groupBy({ by: ['status'], _count: { _all: true } });
  console.log(`  users: ${await prisma.user.count()}  teams: ${teams.size}  rules: ${rules.length}`);
  console.log(`  leads: ${leads.length} (${byStatus.map((s) => `${s.status} ${s._count._all}`).join(', ')})`);
  console.log(`  activities: ${activities.length}  score attempts: ${attempts.length}`);
  console.log(`  follow-up: ${followup.enrollments.length} enrolments, ${followup.messages.length} messages, ${followup.meetings.length} meetings`);
  console.log('\nDemo logins (password Demo1234!): admin@leadflow.dev, manager@leadflow.dev, rep1..rep6@leadflow.dev');
}

// ---------- follow-up history ----------

const REPLIES = {
  meeting: ['Yes, can we talk Thursday afternoon?', 'Sounds good. Is tomorrow at 10 possible?', 'Sure, happy to do a quick call this week'],
  question: ['Does it integrate with HubSpot?', 'Do you support SSO with Okta?', 'Is there an API for importing leads?'],
  not_interested: ['Thanks, we went with another tool.', 'Not right now, maybe next quarter.'],
} as const;

/**
 * Sequences, settings and 30 days of follow-up conversations for the seeded leads: leads
 * with a phone number mostly gave consent; a share replied, some booked a call, a few opted out.
 * Mutates the lead rows (consent, E.164 number, last reply) before they are inserted.
 */
async function followupHistory(leads: Prisma.LeadCreateManyInput[], now: number) {
  const companyName = 'Northwind Cloud';
  await prisma.setting.create({ data: { key: 'followup', value: { enabled: true, sendFrom: '08:00', sendUntil: '20:00', autoReplyBooking: true, companyName } } });
  const speed = await prisma.sequence.create({
    data: {
      name: 'Speed to lead',
      channel: 'SMS',
      tiers: ['HOT', 'WARM'],
      steps: [
        { delayMinutes: 0, mode: 'ai', text: 'Hi {firstName}, {repName} from {company} here. Thanks for reaching out! Happy to walk you through it on a short call: {bookingLink}' },
        { delayMinutes: 24 * 60, mode: 'template', text: 'Hi {firstName}, just checking in. If a quick call helps, pick any time here: {bookingLink}' },
        { delayMinutes: 3 * 24 * 60, mode: 'template', text: "Hi {firstName}, last nudge from me. Grab a slot whenever it suits: {bookingLink} – reply STOP and I won't text again." },
      ],
    },
  });
  await prisma.sequence.create({
    data: {
      name: 'WhatsApp nurture',
      channel: 'WHATSAPP',
      tiers: ['COLD'],
      enabled: false,
      steps: [
        { delayMinutes: 0, mode: 'template', text: 'Hi {firstName}, thanks for your interest in {company}. Questions? Reply here, or book a call: {bookingLink}', whatsappContentSid: `HX${'0'.repeat(32)}` },
        { delayMinutes: 2 * 24 * 60, mode: 'template', text: 'Hi {firstName}, would a 20-minute walkthrough help? {bookingLink}', whatsappContentSid: `HX${'1'.repeat(32)}` },
      ],
    },
  });
  const users = new Map((await prisma.user.findMany({ select: { id: true, name: true } })).map((u) => [u.id, u.name]));
  const enrollments: Prisma.EnrollmentCreateManyInput[] = [];
  const messages: Prisma.MessageCreateManyInput[] = [];
  const meetings: Prisma.MeetingCreateManyInput[] = [];
  const activities: Prisma.ActivityCreateManyInput[] = [];
  const slotsTaken = new Set<string>();
  const appUrl = process.env.APP_URL ?? 'http://localhost:3000';

  for (const lead of leads) {
    if (!lead.phone || !lead.ownerId || (lead.tier !== 'HOT' && lead.tier !== 'WARM') || rand() > 0.75) continue;
    const leadId = lead.id!;
    const created = new Date(lead.createdAt as Date).getTime();
    const ageMin = (now - created) / MINUTE;
    lead.messagingConsent = true;
    lead.phoneE164 = lead.phone.replace(/[^\d+]/g, '');
    const token = randomUUID().replace(/-/g, '');
    const enrollmentId = randomUUID();
    const rep = users.get(lead.ownerId)!;
    const link = `${appUrl}/book/${token}`;
    const out = (step: number, at: number, body: string, author: string) => {
      const id = randomUUID();
      messages.push({ id, leadId, enrollmentId, channel: 'SMS', direction: 'OUTBOUND', body, status: 'DELIVERED', stepIndex: step, author, providerId: `mock-${id}`, createdAt: new Date(at), sentAt: new Date(at), deliveredAt: new Date(at + 1500), meta: author === 'ai' ? { promptVersion: 'followup-v1', provider: 'mock' } : {} });
      activities.push({ leadId, type: 'MESSAGE_SENT', payload: { channel: 'SMS', author, messageId: id, body: body.slice(0, 200) }, createdAt: new Date(at) });
    };
    // Speed to lead: the first text goes out a few seconds after routing.
    const firstAt = created + between(3, 9) * 1000 + between(0, 900);
    const topic = /demo/i.test(String(lead.message)) ? ' about a demo' : /pricing|price/i.test(String(lead.message)) ? ' about pricing' : '';
    out(0, firstAt, `Hi ${lead.firstName}, ${rep.split(' ')[0]} from ${companyName} here. Thanks for reaching out${topic}${lead.companyName ? ` for ${lead.companyName}` : ''}. Happy to walk you through it on a short call: ${link}`, 'ai');

    const roll = rand();
    const outcome = roll < 0.16 ? 'booked' : roll < 0.38 ? 'replied' : roll < 0.42 ? 'opted_out' : 'silent';
    const replyAt = firstAt + between(2, 240) * MINUTE;
    let status: 'ACTIVE' | 'REPLIED' | 'BOOKED' | 'COMPLETED' | 'OPTED_OUT' = 'ACTIVE';
    let step = 1;
    let endedAt: Date | null = null;
    let stopReason: string | null = null;
    if (outcome !== 'silent' && replyAt < now) {
      const kind = outcome === 'booked' ? 'meeting' : outcome === 'opted_out' ? 'opt_out' : pick(['meeting', 'question', 'question', 'not_interested'] as const);
      const body = kind === 'opt_out' ? 'STOP' : pick(REPLIES[kind]);
      const inId = randomUUID();
      messages.push({ id: inId, leadId, enrollmentId, channel: 'SMS', direction: 'INBOUND', body, status: 'RECEIVED', author: 'lead', intent: kind, providerId: `mock-in-${inId}`, createdAt: new Date(replyAt) });
      activities.push({ leadId, type: kind === 'opt_out' ? 'OPTED_OUT' : 'MESSAGE_RECEIVED', payload: { channel: 'SMS', messageId: inId, body }, createdAt: new Date(replyAt) });
      lead.lastInboundAt = new Date(replyAt);
      endedAt = new Date(replyAt);
      if (kind === 'opt_out') {
        lead.optedOutAt = new Date(replyAt);
        status = 'OPTED_OUT';
        stopReason = 'The lead opted out';
      } else {
        status = 'REPLIED';
        stopReason = 'The lead replied';
        if (kind === 'meeting') {
          const autoId = randomUUID();
          const t = replyAt + 4000;
          messages.push({ id: autoId, leadId, enrollmentId: null, channel: 'SMS', direction: 'OUTBOUND', body: `Great, ${lead.firstName}! Pick any time that suits you here: ${link} – ${rep.split(' ')[0]}`, status: 'DELIVERED', author: 'system', providerId: `mock-${autoId}`, createdAt: new Date(t), sentAt: new Date(t), deliveredAt: new Date(t + 1200) });
        }
        if (outcome === 'booked') {
          const bookedAt = replyAt + between(5, 90) * MINUTE;
          let start = new Date(bookedAt + between(1, 4) * DAY);
          start.setUTCMinutes(start.getUTCMinutes() < 30 ? 0 : 30, 0, 0);
          start.setUTCHours(Math.min(Math.max(start.getUTCHours(), 13), 20));
          while (slotsTaken.has(`${lead.ownerId}|${start.getTime()}`)) start = new Date(start.getTime() + 30 * MINUTE);
          slotsTaken.add(`${lead.ownerId}|${start.getTime()}`);
          meetings.push({ leadId, userId: lead.ownerId, startsAt: start, endsAt: new Date(start.getTime() + 30 * MINUTE), provider: 'native', status: 'BOOKED', createdAt: new Date(bookedAt) });
          activities.push({ leadId, type: 'MEETING_BOOKED', payload: { startsAt: start.toISOString(), provider: 'native' }, createdAt: new Date(bookedAt) });
          status = 'BOOKED';
          stopReason = 'Call booked';
          endedAt = new Date(bookedAt);
        }
      }
    } else {
      // No reply: follow-ups at +1 day and +3 days, as far as the lead's age allows.
      const nudges = [24 * 60, 4 * 24 * 60].filter((m) => m < ageMin);
      nudges.forEach((m, i) => out(i + 1, firstAt + m * MINUTE, i === 0 ? `Hi ${lead.firstName}, just checking in. If a quick call helps, pick any time here: ${link}` : `Hi ${lead.firstName}, last nudge from me. Grab a slot whenever it suits: ${link} – reply STOP and I won't text again.`, 'template'));
      step = 1 + nudges.length;
      if (step >= 3) {
        status = 'COMPLETED';
        stopReason = 'All steps sent';
        endedAt = new Date(firstAt + 4 * 24 * 60 * MINUTE);
      }
    }
    const nextRunAt = status === 'ACTIVE' ? new Date(firstAt + (step === 1 ? 24 * 60 : 4 * 24 * 60) * MINUTE) : null;
    enrollments.push({ id: enrollmentId, leadId, sequenceId: speed.id, status, currentStep: step, nextRunAt, stopReason, bookingToken: token, createdAt: new Date(firstAt - 2000), endedAt });
  }
  return { enrollments, messages, meetings, activities };
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
