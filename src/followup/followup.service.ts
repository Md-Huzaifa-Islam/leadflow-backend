import { randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma, type Enrollment, type Lead, type Message, type Sequence, type User } from '@prisma/client';
import { AppException } from '../common/app-exception';
import type { AuthUser } from '../common/request-context';
import { ENV, type Env } from '../config/env';
import { EventsService } from '../events/events.service';
import { MessagingProvider, PermanentSendError } from '../messaging/messaging.provider';
import { PrismaService } from '../prisma/prisma.service';
import { QUEUES } from '../queues/queue-names';
import { QueueService } from '../queues/queue.service';
import {
  DEFAULT_FOLLOWUP_SETTINGS,
  followupSettingsSchema,
  isOptOut,
  nextSendTime,
  normalizePhone,
  renderTemplate,
  sequenceStepSchema,
  timezoneForCountry,
  type Channel,
  type FollowupSettings,
  type MessageVars,
  type SequenceStep,
} from '../shared';
import { FollowupComposer } from './composer';

export const WHATSAPP_WINDOW_MS = 24 * 3600 * 1000;
const SETTINGS_KEY = 'followup';
/** Provider status order: a late "sent" callback never overwrites "delivered". */
const STATUS_RANK: Record<string, number> = { QUEUED: 0, SENT: 1, DELIVERED: 2, READ: 3, FAILED: 4 };

export interface StepJob {
  enrollmentId: string;
  step: number;
}

export interface InboundMessage {
  /** Sender in E.164. */
  from: string;
  body: string;
  channel: Channel;
  providerId: string;
}

type LeadWithOwner = Lead & { owner: Pick<User, 'id' | 'name' | 'timezone'> | null };
type FullEnrollment = Enrollment & { lead: LeadWithOwner; sequence: Sequence };

export const parseSteps = (steps: unknown): SequenceStep[] => sequenceStepSchema.array().parse(steps);

/**
 * Speed-to-lead follow-up: enrol a lead in a sequence after routing, send each step by SMS
 * or WhatsApp inside the lead's local daytime, stop the moment the lead replies, books or
 * opts out. Every state change happens under a row lock on the enrolment, so a reply that
 * lands while a step is due always wins, and a redelivered job never sends twice.
 */
@Injectable()
export class FollowupService {
  private readonly logger = new Logger(FollowupService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queues: QueueService,
    private readonly events: EventsService,
    private readonly messaging: MessagingProvider,
    private readonly composer: FollowupComposer,
    @Inject(ENV) private readonly env: Env,
  ) {}

  // ---------- Settings ----------

  async settings(): Promise<FollowupSettings> {
    const row = await this.prisma.setting.findUnique({ where: { key: SETTINGS_KEY } });
    const parsed = followupSettingsSchema.safeParse({ ...DEFAULT_FOLLOWUP_SETTINGS, ...((row?.value as object) ?? {}) });
    return parsed.success ? parsed.data : DEFAULT_FOLLOWUP_SETTINGS;
  }

  async updateSettings(patch: Partial<FollowupSettings>) {
    const next = followupSettingsSchema.parse({ ...(await this.settings()), ...patch });
    if (next.sendFrom >= next.sendUntil) throw AppException.badRequest('The send window must start before it ends (same day)');
    await this.prisma.setting.upsert({ where: { key: SETTINGS_KEY }, create: { key: SETTINGS_KEY, value: next }, update: { value: next } });
    return next;
  }

  bookingLink(token: string) {
    return `${this.env.APP_URL}/book/${token}`;
  }

  private vars(lead: LeadWithOwner, enrollment: Pick<Enrollment, 'bookingToken'>, settings: FollowupSettings): MessageVars {
    return {
      firstName: lead.firstName ?? 'there',
      repName: lead.owner?.name ?? `the ${settings.companyName} team`,
      company: settings.companyName,
      bookingLink: this.bookingLink(enrollment.bookingToken),
    };
  }

  /** Why the lead can't be messaged, or null when it can. Fills in the E.164 number when enrichment found the country later. */
  private async messagingBlocker(lead: Lead): Promise<string | null> {
    if (lead.optedOutAt) return 'The lead opted out of messages';
    if (!lead.messagingConsent) return 'No consent to SMS / WhatsApp messages';
    if (!lead.phoneE164) {
      const e164 = normalizePhone(lead.phone, lead.country);
      if (!e164) return lead.phone ? 'The phone number is not valid' : 'No phone number';
      await this.prisma.lead.update({ where: { id: lead.id }, data: { phoneE164: e164 } });
      lead.phoneE164 = e164;
    }
    return null;
  }

  // ---------- Enrolment ----------

  /**
   * Starts a sequence for a lead. Automatic enrolment (after routing) happens once per
   * lead, for the first enabled sequence covering its tier; a manual one can pick any sequence.
   */
  async enroll(leadId: string, opts: { manual?: { actor: AuthUser; sequenceId?: string } } = {}) {
    const lead = await this.prisma.lead.findUnique({ where: { id: leadId }, include: { owner: { select: { id: true, name: true, timezone: true } } } });
    if (!lead) throw AppException.notFound('Lead');
    const manual = opts.manual;
    if (manual && manual.actor.role === 'REP' && lead.ownerId !== manual.actor.id) throw AppException.notFound('Lead');
    const settings = await this.settings();
    const refuse = (reason: string) => {
      if (manual) throw AppException.conflict(reason);
      return { status: 'skipped' as const, reason };
    };
    if (!manual && !settings.enabled) return refuse('Follow-up is turned off');
    if (lead.status === 'CLOSED') return refuse('The lead is closed');
    const blocker = await this.messagingBlocker(lead);
    if (blocker) return refuse(blocker);
    if (!manual && (await this.prisma.enrollment.count({ where: { leadId } }))) return refuse('Already enrolled once');

    const sequences = await this.prisma.sequence.findMany({ where: { enabled: true }, orderBy: { createdAt: 'asc' } });
    const sequence = manual?.sequenceId
      ? sequences.find((s) => s.id === manual.sequenceId)
      : (sequences.find((s) => lead.tier && s.tiers.includes(lead.tier)) ?? (manual ? sequences[0] : undefined));
    if (!sequence) return refuse(manual?.sequenceId ? 'Sequence not found or disabled' : `No enabled sequence covers ${lead.tier ?? 'unscored'} leads`);

    let enrollment: Enrollment;
    try {
      enrollment = await this.prisma.$transaction(async (tx) => {
        const e = await tx.enrollment.create({
          data: { leadId, sequenceId: sequence.id, bookingToken: randomBytes(18).toString('base64url'), nextRunAt: new Date() },
        });
        await tx.activity.create({
          data: { leadId, actorId: manual?.actor.id ?? null, type: 'NOTE', payload: { body: `Follow-up started: ${sequence.name} (${sequence.channel === 'WHATSAPP' ? 'WhatsApp' : 'SMS'})`, system: true } },
        });
        return e;
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return refuse('A follow-up is already running for this lead');
      throw err;
    }
    await this.schedule(enrollment.id, 0, new Date());
    return { status: 'enrolled' as const, enrollmentId: enrollment.id, sequenceId: sequence.id };
  }

  private async schedule(enrollmentId: string, step: number, at: Date) {
    const delay = Math.max(0, at.getTime() - Date.now());
    await this.queues.add(QUEUES.FOLLOWUP, 'step', { enrollmentId, step } satisfies StepJob, { jobId: `step-${enrollmentId}-${step}-${at.getTime()}`, delay });
  }

  private async end(enrollmentId: string, status: Enrollment['status'], reason: string, actorId: string | null = null) {
    const ended = await this.prisma.enrollment.updateMany({
      where: { id: enrollmentId, status: 'ACTIVE' },
      data: { status, stopReason: reason, endedAt: new Date(), nextRunAt: null },
    });
    if (ended.count) {
      const e = await this.prisma.enrollment.findUniqueOrThrow({ where: { id: enrollmentId }, select: { leadId: true } });
      await this.prisma.activity.create({ data: { leadId: e.leadId, actorId, type: 'FOLLOWUP_STOPPED', payload: { status, reason } } });
      await this.events.publish('lead.updated', e.leadId, { followup: status });
    }
    return ended.count > 0;
  }

  // ---------- Steps ----------

  /** Sends one step. Safe to call again for the same step (redelivery, retries). */
  async runStep(job: StepJob, now = new Date()): Promise<{ status: string; at?: Date; reason?: string }> {
    const e = (await this.prisma.enrollment.findUnique({
      where: { id: job.enrollmentId },
      include: { sequence: true, lead: { include: { owner: { select: { id: true, name: true, timezone: true } } } } },
    })) as FullEnrollment | null;
    if (!e || e.status !== 'ACTIVE' || e.currentStep !== job.step) return { status: 'skipped' };
    const steps = parseSteps(e.sequence.steps);
    const step = steps[job.step];
    if (!step) {
      await this.end(e.id, 'COMPLETED', 'All steps sent');
      return { status: 'completed' };
    }
    const lead = e.lead;
    const blocker = (lead.status === 'CLOSED' ? 'The lead was closed' : null) ?? (await this.messagingBlocker(lead));
    if (blocker) {
      await this.end(e.id, 'STOPPED', blocker);
      return { status: 'stopped', reason: blocker };
    }

    const settings = await this.settings();
    const tz = timezoneForCountry(lead.country) ?? lead.owner?.timezone ?? 'UTC';
    const at = nextSendTime(now, tz, settings.sendFrom, settings.sendUntil);
    if (at.getTime() > now.getTime()) {
      await this.prisma.enrollment.update({ where: { id: e.id }, data: { nextRunAt: at } });
      await this.schedule(e.id, job.step, at);
      return { status: 'deferred', at };
    }

    const channel = e.sequence.channel as Channel;
    const windowOpen = !!lead.lastInboundAt && now.getTime() - lead.lastInboundAt.getTime() < WHATSAPP_WINDOW_MS;
    const needsTemplate = channel === 'WHATSAPP' && !windowOpen;
    const vars = this.vars(lead, e, settings);

    let message = await this.prisma.message.findUnique({ where: { enrollmentId_stepIndex: { enrollmentId: e.id, stepIndex: job.step } } });
    if (message && message.status !== 'FAILED') {
      if (message.status === 'QUEUED') {
        // A previous run stopped between "about to send" and "sent": the provider may or may not
        // have the message. Resending could text the lead twice, so mark it and move on.
        await this.prisma.message.update({ where: { id: message.id }, data: { status: 'FAILED', error: 'Delivery outcome unknown after a worker restart; not resent' } });
      }
      return this.advance(e, steps, job.step, now);
    }
    if (!message) {
      const composed = needsTemplate
        ? { body: renderTemplate(step.text, vars), author: 'template' as const, meta: { whatsappTemplate: true } }
        : await this.composer.compose(lead, step, job.step, vars);
      try {
        message = await this.prisma.$transaction(async (tx) => {
          // The lock serialises this with replies, opt-outs and bookings for the same enrolment.
          const [row] = await tx.$queryRaw<Array<{ status: string; current_step: number }>>`
            SELECT status, current_step FROM enrollments WHERE id = ${e.id}::uuid FOR UPDATE`;
          if (!row || row.status !== 'ACTIVE' || row.current_step !== job.step) return null;
          return tx.message.create({
            data: {
              leadId: lead.id,
              enrollmentId: e.id,
              channel,
              direction: 'OUTBOUND',
              body: composed.body,
              status: 'QUEUED',
              stepIndex: job.step,
              author: composed.author,
              templateSid: needsTemplate ? (step.whatsappContentSid ?? null) : null,
              meta: composed.meta as Prisma.InputJsonValue,
            },
          });
        });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return { status: 'skipped' };
        throw err;
      }
      if (!message) return { status: 'skipped' };
    } else {
      message = await this.prisma.message.update({ where: { id: message.id }, data: { status: 'QUEUED', error: null } });
    }

    if (needsTemplate && !step.whatsappContentSid && this.messaging.name === 'twilio') {
      await this.failMessage(message, 'WhatsApp needs an approved template outside the 24-hour window: set a Content SID on this step');
      await this.end(e.id, 'FAILED', 'No WhatsApp template for this step');
      return { status: 'failed' };
    }
    const sent = await this.deliver(message, lead.phoneE164!, needsTemplate && step.whatsappContentSid ? { contentSid: step.whatsappContentSid, variables: { '1': vars.firstName, '2': vars.repName, '3': vars.bookingLink } } : undefined);
    if (!sent) {
      await this.end(e.id, 'FAILED', message.error ?? 'Sending failed');
      return { status: 'failed' };
    }
    return this.advance(e, steps, job.step, now);
  }

  private async advance(e: Enrollment, steps: SequenceStep[], step: number, now: Date) {
    const next = steps[step + 1];
    const runAt = next ? new Date(now.getTime() + next.delayMinutes * 60_000) : null;
    const moved = await this.prisma.enrollment.updateMany({
      where: { id: e.id, status: 'ACTIVE', currentStep: step },
      data: next ? { currentStep: step + 1, nextRunAt: runAt } : { currentStep: step + 1, status: 'COMPLETED', stopReason: 'All steps sent', endedAt: now, nextRunAt: null },
    });
    if (moved.count && runAt) await this.schedule(e.id, step + 1, runAt);
    return { status: 'sent' };
  }

  private async failMessage(message: Message, error: string) {
    await this.prisma.message.update({ where: { id: message.id }, data: { status: 'FAILED', error } });
    await this.events.publish('lead.updated', message.leadId, { message: message.id });
  }

  /**
   * Hands a QUEUED message to the provider and records the outcome. Permanent errors return
   * false; temporary ones are rethrown so the queue retries the job.
   */
  private async deliver(message: Message, to: string, template?: { contentSid: string; variables: Record<string, string> }): Promise<boolean> {
    try {
      const res = await this.messaging.send({ channel: message.channel as Channel, to, body: message.body, template });
      const now = new Date();
      await this.prisma.$transaction([
        this.prisma.message.update({
          where: { id: message.id },
          data: { status: res.status === 'QUEUED' ? 'SENT' : res.status, providerId: res.providerId, sentAt: now, deliveredAt: res.status === 'DELIVERED' ? now : null, error: res.error ?? null },
        }),
        this.prisma.activity.create({
          data: { leadId: message.leadId, actorId: message.authorId, type: 'MESSAGE_SENT', payload: { channel: message.channel, author: message.author, messageId: message.id, body: message.body.slice(0, 200) } },
        }),
      ]);
      await this.events.publish('lead.updated', message.leadId, { message: message.id });
      return res.status !== 'FAILED';
    } catch (err) {
      const error = (err as Error).message;
      await this.failMessage(message, error);
      if (err instanceof PermanentSendError) return false;
      throw err;
    }
  }

  /** Called by the processor when a step job has used up its retries. */
  async giveUp(job: StepJob, error: string) {
    await this.end(job.enrollmentId, 'FAILED', `Sending failed after retries: ${error}`);
  }

  // ---------- Inbound ----------

  /** A message from a lead (Twilio webhook, or "Simulate reply" with the mock provider). */
  async handleInbound(m: InboundMessage) {
    const lead = await this.prisma.lead.findFirst({ where: { phoneE164: m.from }, orderBy: { updatedAt: 'desc' } });
    if (!lead) {
      this.logger.warn({ from: m.from.replace(/\d(?=\d{4})/g, '•') }, 'Inbound message from an unknown number');
      return { status: 'unknown_sender' as const };
    }
    const optOut = isOptOut(m.body);
    const now = new Date();
    let message: Message;
    try {
      message = await this.prisma.$transaction(async (tx) => {
        const active = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM enrollments WHERE lead_id = ${lead.id}::uuid AND status = 'ACTIVE' FOR UPDATE`;
        const created = await tx.message.create({
          data: { leadId: lead.id, enrollmentId: active[0]?.id ?? null, channel: m.channel, direction: 'INBOUND', body: m.body, status: 'RECEIVED', author: 'lead', providerId: m.providerId, intent: optOut ? 'opt_out' : null },
        });
        await tx.lead.update({ where: { id: lead.id }, data: { lastInboundAt: now, ...(optOut ? { optedOutAt: now } : {}) } });
        if (active[0]) {
          await tx.enrollment.update({
            where: { id: active[0].id },
            data: optOut ? { status: 'OPTED_OUT', stopReason: 'The lead opted out', endedAt: now, nextRunAt: null } : { status: 'REPLIED', stopReason: 'The lead replied', endedAt: now, nextRunAt: null },
          });
        }
        await tx.activity.create({ data: { leadId: lead.id, type: optOut ? 'OPTED_OUT' : 'MESSAGE_RECEIVED', payload: { channel: m.channel, messageId: created.id, body: m.body.slice(0, 200) } } });
        return created;
      });
    } catch (err) {
      // Twilio retries webhooks: the provider id makes a repeat a no-op.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return { status: 'duplicate' as const };
      throw err;
    }
    await this.events.publish(optOut ? 'lead.opted_out' : 'lead.replied', lead.id, { messageId: message.id, channel: m.channel, body: m.body.slice(0, 500) });
    if (optOut) {
      // Carriers and Twilio confirm SMS opt-outs themselves; WhatsApp gets one confirmation from us.
      if (m.channel === 'WHATSAPP') await this.sendSystem(lead.id, m.channel, `You won't get more messages from us. Thanks, ${(await this.settings()).companyName}`, { ignoreOptOut: true });
    } else {
      await this.queues.add(QUEUES.FOLLOWUP, 'classify', { messageId: message.id }, { jobId: `classify-${message.id}` });
    }
    return { status: optOut ? ('opted_out' as const) : ('received' as const), messageId: message.id, leadId: lead.id };
  }

  /** Labels a reply; a reply asking for a call gets the booking link straight away. */
  async classify(messageId: string) {
    const message = await this.prisma.message.findUnique({ where: { id: messageId } });
    if (!message || message.intent) return;
    const lastOut = await this.prisma.message.findFirst({ where: { leadId: message.leadId, direction: 'OUTBOUND', createdAt: { lt: message.createdAt } }, orderBy: { createdAt: 'desc' } });
    const intent = await this.composer.classify(message.body, lastOut?.body ?? null);
    await this.prisma.message.update({ where: { id: messageId }, data: { intent } });
    await this.events.publish('lead.updated', message.leadId, { message: messageId, intent });
    if (intent === 'opt_out') {
      const now = new Date();
      await this.prisma.lead.update({ where: { id: message.leadId }, data: { optedOutAt: now } });
      await this.prisma.activity.create({ data: { leadId: message.leadId, type: 'OPTED_OUT', payload: { messageId, detectedBy: 'intent' } } });
      await this.events.publish('lead.opted_out', message.leadId, { messageId });
      return;
    }
    if (intent === 'meeting' && (await this.settings()).autoReplyBooking) {
      const enrollment = await this.prisma.enrollment.findFirst({ where: { leadId: message.leadId }, orderBy: { createdAt: 'desc' } });
      const booked = await this.prisma.meeting.count({ where: { leadId: message.leadId, status: 'BOOKED' } });
      if (enrollment && !booked) {
        const lead = await this.prisma.lead.findUniqueOrThrow({ where: { id: message.leadId }, include: { owner: { select: { name: true } } } });
        const rep = lead.owner?.name.split(' ')[0];
        await this.sendSystem(message.leadId, message.channel as Channel, `Great${lead.firstName ? `, ${lead.firstName}` : ''}! Pick any time that suits you here: ${this.bookingLink(enrollment.bookingToken)}${rep ? ` – ${rep}` : ''}`);
      }
    }
  }

  /** Free-text message outside a sequence (rep reply, booking-link auto reply, opt-out confirmation). */
  private async sendSystem(leadId: string, channel: Channel, body: string, opts: { authorId?: string; ignoreOptOut?: boolean } = {}) {
    const lead = await this.prisma.lead.findUniqueOrThrow({ where: { id: leadId } });
    if (!lead.phoneE164 || (lead.optedOutAt && !opts.ignoreOptOut)) return null;
    const message = await this.prisma.message.create({
      data: { leadId, channel, direction: 'OUTBOUND', body, status: 'QUEUED', author: opts.authorId ? 'rep' : 'system', authorId: opts.authorId ?? null },
    });
    try {
      await this.deliver(message, lead.phoneE164);
    } catch {
      // Already recorded as FAILED on the message; a rep can resend from the conversation.
    }
    return this.prisma.message.findUniqueOrThrow({ where: { id: message.id } });
  }

  /** Delivery receipts. Status only moves forward. */
  async updateStatus(providerId: string, providerStatus: string, errorCode?: string) {
    const map: Record<string, Message['status']> = { sent: 'SENT', delivered: 'DELIVERED', read: 'READ', failed: 'FAILED', undelivered: 'FAILED' };
    const status = map[providerStatus.toLowerCase()];
    if (!status) return { updated: false };
    const message = await this.prisma.message.findUnique({ where: { providerId } });
    if (!message || STATUS_RANK[status]! <= (STATUS_RANK[message.status] ?? 0)) return { updated: false };
    await this.prisma.message.update({
      where: { id: message.id },
      data: { status, deliveredAt: status === 'DELIVERED' || status === 'READ' ? (message.deliveredAt ?? new Date()) : message.deliveredAt, error: status === 'FAILED' ? `Not delivered${errorCode ? ` (Twilio error ${errorCode})` : ''}` : message.error },
    });
    await this.events.publish('lead.updated', message.leadId, { message: message.id });
    return { updated: true };
  }

  // ---------- Staff actions ----------

  private async leadFor(id: string, user: AuthUser) {
    const lead = await this.prisma.lead.findUnique({ where: { id } });
    if (!lead || (user.role === 'REP' && lead.ownerId !== user.id)) throw AppException.notFound('Lead');
    return lead;
  }

  /** The channel a conversation continues on: the lead's last message, else the latest sequence's. */
  private async channelFor(leadId: string): Promise<Channel> {
    const last = await this.prisma.message.findFirst({ where: { leadId }, orderBy: { createdAt: 'desc' }, select: { channel: true } });
    if (last) return last.channel as Channel;
    const e = await this.prisma.enrollment.findFirst({ where: { leadId }, orderBy: { createdAt: 'desc' }, include: { sequence: { select: { channel: true } } } });
    return (e?.sequence.channel as Channel | undefined) ?? 'SMS';
  }

  async sendRepMessage(leadId: string, body: string, user: AuthUser) {
    const lead = await this.leadFor(leadId, user);
    const blocker = await this.messagingBlocker(lead);
    if (blocker) throw AppException.conflict(blocker);
    const channel = await this.channelFor(leadId);
    if (channel === 'WHATSAPP' && !(lead.lastInboundAt && Date.now() - lead.lastInboundAt.getTime() < WHATSAPP_WINDOW_MS)) {
      throw AppException.conflict("WhatsApp only allows free text within 24 hours of the lead's last message");
    }
    // A rep writing by hand takes over from the automatic sequence.
    const active = await this.prisma.enrollment.findFirst({ where: { leadId, status: 'ACTIVE' } });
    if (active) await this.end(active.id, 'STOPPED', 'A rep took over the conversation', user.id);
    const message = await this.sendSystem(leadId, channel, body, { authorId: user.id });
    if (!lead.firstContactedAt) await this.prisma.lead.update({ where: { id: leadId }, data: { firstContactedAt: new Date() } });
    return message;
  }

  async stop(leadId: string, user: AuthUser) {
    await this.leadFor(leadId, user);
    const active = await this.prisma.enrollment.findFirst({ where: { leadId, status: 'ACTIVE' } });
    if (!active) throw AppException.conflict('No follow-up is running for this lead');
    await this.end(active.id, 'STOPPED', `Stopped by ${user.email}`, user.id);
    return { status: 'stopped' };
  }

  async simulateInbound(leadId: string, body: string, user: AuthUser) {
    if (this.messaging.name !== 'mock') throw AppException.conflict('Simulated replies are only available with the mock messaging provider');
    const lead = await this.leadFor(leadId, user);
    if (!lead.phoneE164) throw AppException.conflict('The lead has no phone number');
    return this.handleInbound({ from: lead.phoneE164, body, channel: await this.channelFor(leadId), providerId: `mock-in-${randomUUID()}` });
  }

  async conversation(leadId: string, user: AuthUser) {
    const lead = await this.leadFor(leadId, user);
    const [messages, enrollments, meetings] = await Promise.all([
      this.prisma.message.findMany({ where: { leadId }, orderBy: { createdAt: 'asc' }, take: 500 }),
      this.prisma.enrollment.findMany({ where: { leadId }, orderBy: { createdAt: 'desc' }, include: { sequence: { select: { id: true, name: true, channel: true, steps: true } } } }),
      this.prisma.meeting.findMany({ where: { leadId }, orderBy: { startsAt: 'asc' }, include: { user: { select: { id: true, name: true } } } }),
    ]);
    const latest = enrollments[0];
    const blocker = lead.optedOutAt ? 'Opted out' : !lead.messagingConsent ? 'No messaging consent' : !lead.phoneE164 ? 'No valid phone number' : null;
    return {
      lead: {
        id: lead.id,
        phone: lead.phone,
        phoneE164: lead.phoneE164,
        messagingConsent: lead.messagingConsent,
        optedOutAt: lead.optedOutAt,
        lastInboundAt: lead.lastInboundAt,
        whatsappWindowOpen: !!lead.lastInboundAt && Date.now() - lead.lastInboundAt.getTime() < WHATSAPP_WINDOW_MS,
        canMessage: !blocker,
        blocker,
      },
      channel: await this.channelFor(leadId),
      provider: this.messaging.name,
      enrollment: latest
        ? {
            id: latest.id,
            status: latest.status,
            currentStep: latest.currentStep,
            totalSteps: (latest.sequence.steps as unknown[]).length,
            nextRunAt: latest.nextRunAt,
            stopReason: latest.stopReason,
            createdAt: latest.createdAt,
            endedAt: latest.endedAt,
            sequence: { id: latest.sequence.id, name: latest.sequence.name, channel: latest.sequence.channel },
            bookingLink: this.bookingLink(latest.bookingToken),
          }
        : null,
      messages: messages.map((m) => ({
        id: m.id,
        direction: m.direction,
        channel: m.channel,
        body: m.body,
        status: m.status,
        author: m.author,
        intent: m.intent,
        error: m.error,
        stepIndex: m.stepIndex,
        aiFallback: !!(m.meta as { fallback?: boolean }).fallback,
        createdAt: m.createdAt,
        sentAt: m.sentAt,
        deliveredAt: m.deliveredAt,
      })),
      meetings: meetings.map((mt) => ({ id: mt.id, startsAt: mt.startsAt, endsAt: mt.endsAt, status: mt.status, provider: mt.provider, rep: mt.user })),
    };
  }

  /** Speed to lead, reply and booking rates over the last `days`. */
  async stats(days: number) {
    const since = new Date(Date.now() - days * 86_400_000);
    const [byStatus] = await Promise.all([this.prisma.enrollment.groupBy({ by: ['status'], where: { createdAt: { gte: since } }, _count: true })]);
    const count = (s: string) => byStatus.find((r) => r.status === s)?._count ?? 0;
    const enrolled = byStatus.reduce((n, r) => n + r._count, 0);
    const [speed] = await this.prisma.$queryRaw<Array<{ p50: number | null; p90: number | null }>>`
      SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY s) AS p50, percentile_cont(0.9) WITHIN GROUP (ORDER BY s) AS p90
      FROM (
        SELECT EXTRACT(EPOCH FROM (min(m.sent_at) - l.created_at)) AS s
        FROM enrollments e JOIN leads l ON l.id = e.lead_id JOIN messages m ON m.enrollment_id = e.id AND m.step_index = 0 AND m.sent_at IS NOT NULL
        WHERE e.created_at >= ${since}
        GROUP BY e.id, l.created_at
      ) t`;
    const meetings = await this.prisma.meeting.count({ where: { createdAt: { gte: since }, status: 'BOOKED' } });
    const replied = count('REPLIED') + count('BOOKED');
    return {
      days,
      enrolled,
      active: count('ACTIVE'),
      replied,
      booked: count('BOOKED'),
      optedOut: count('OPTED_OUT'),
      failed: count('FAILED'),
      meetings,
      replyRate: enrolled ? replied / enrolled : 0,
      bookingRate: enrolled ? count('BOOKED') / enrolled : 0,
      speedToLeadSeconds: { p50: speed?.p50 ?? null, p90: speed?.p90 ?? null },
    };
  }
}
