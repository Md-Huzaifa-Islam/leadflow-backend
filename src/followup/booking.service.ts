import { createHmac, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma, type User } from '@prisma/client';
import { AppException } from '../common/app-exception';
import { ENV, type Env } from '../config/env';
import { EventsService } from '../events/events.service';
import { LeadsService } from '../leads/leads.service';
import { PrismaService } from '../prisma/prisma.service';
import { zonedParts, zonedTimeToUtc } from '../shared';

export const SLOT_MINUTES = 30;
const DAYS_AHEAD = 7;
const MIN_NOTICE_MS = 2 * 3600 * 1000;
const MAX_SLOTS = 40;

type Rep = Pick<User, 'id' | 'name' | 'timezone' | 'workStart' | 'workEnd' | 'workDays'>;

/** Free 30-minute slots in the rep's working hours over the next week, minus booked meetings. */
export function freeSlots(rep: Rep, booked: Date[], now = new Date()): Date[] {
  const taken = new Set(booked.map((d) => d.getTime()));
  const [sh, sm] = rep.workStart.split(':').map(Number) as [number, number];
  const [eh, em] = rep.workEnd.split(':').map(Number) as [number, number];
  const slots: Date[] = [];
  const today = zonedParts(now, rep.timezone);
  for (let d = 0; d <= DAYS_AHEAD && slots.length < MAX_SLOTS; d++) {
    const day = new Date(Date.UTC(today.year, today.month - 1, today.day + d));
    const weekday = ((day.getUTCDay() + 6) % 7) + 1;
    if (!rep.workDays.includes(weekday)) continue;
    for (let mins = sh * 60 + sm; mins + SLOT_MINUTES <= eh * 60 + em && slots.length < MAX_SLOTS; mins += SLOT_MINUTES) {
      const start = zonedTimeToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), Math.floor(mins / 60), mins % 60, rep.timezone);
      if (start.getTime() - now.getTime() < MIN_NOTICE_MS || taken.has(start.getTime())) continue;
      slots.push(start);
    }
  }
  return slots;
}

/** Cal.com signs webhooks with a hex HMAC-SHA256 of the raw body (header `x-cal-signature-256`). */
export function validCalSignature(secret: string, rawBody: Buffer, header: string | undefined) {
  if (!header) return false;
  const expected = Buffer.from(createHmac('sha256', secret).update(rawBody).digest('hex'));
  const given = Buffer.from(header.trim().toLowerCase());
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/**
 * Booking from the link in a follow-up message. `native`: LeadFlow's own page over the
 * owner's working hours. `calcom`: the link forwards to Cal.com and its webhook reports
 * the booking. Either way the meeting ends the sequence and qualifies the lead.
 */
@Injectable()
export class BookingService {
  private readonly logger = new Logger(BookingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsService,
    private readonly leads: LeadsService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  private async byToken(token: string) {
    const e = await this.prisma.enrollment.findUnique({
      where: { bookingToken: token },
      include: { lead: { include: { owner: { select: { id: true, name: true, timezone: true, workStart: true, workEnd: true, workDays: true, active: true } } } } },
    });
    if (!e) throw AppException.tokenInvalid('This booking link is invalid');
    return e;
  }

  async page(token: string, now = new Date()) {
    const e = await this.byToken(token);
    const lead = e.lead;
    const meeting = await this.prisma.meeting.findFirst({ where: { leadId: lead.id, status: 'BOOKED', startsAt: { gt: now } }, orderBy: { startsAt: 'asc' } });
    const base = { firstName: lead.firstName, repName: lead.owner?.name ?? null, provider: this.env.BOOKING_PROVIDER, slotMinutes: SLOT_MINUTES };
    if (meeting) return { ...base, booked: { startsAt: meeting.startsAt, endsAt: meeting.endsAt }, slots: [], timezone: lead.owner?.timezone ?? 'UTC', redirectUrl: null };
    if (this.env.BOOKING_PROVIDER === 'calcom') {
      const url = new URL(this.env.CALCOM_BOOKING_URL!);
      const name = [lead.firstName, lead.lastName].filter(Boolean).join(' ');
      if (name) url.searchParams.set('name', name);
      url.searchParams.set('email', lead.email);
      return { ...base, booked: null, slots: [], timezone: null, redirectUrl: url.toString() };
    }
    if (!lead.owner?.active) return { ...base, booked: null, slots: [], timezone: null, redirectUrl: null, unavailable: 'Your contact will get in touch with a time shortly.' };
    const booked = await this.prisma.meeting.findMany({ where: { userId: lead.owner.id, status: 'BOOKED', startsAt: { gte: now } }, select: { startsAt: true } });
    return { ...base, booked: null, timezone: lead.owner.timezone, redirectUrl: null, slots: freeSlots(lead.owner, booked.map((b) => b.startsAt), now).map((s) => s.toISOString()) };
  }

  async book(token: string, startsAtIso: string, now = new Date()) {
    if (this.env.BOOKING_PROVIDER !== 'native') throw AppException.conflict('Bookings are made on Cal.com');
    const e = await this.byToken(token);
    const owner = e.lead.owner;
    if (!owner?.active) throw AppException.conflict('No one is available to book with yet');
    const startsAt = new Date(startsAtIso);
    const booked = await this.prisma.meeting.findMany({ where: { userId: owner.id, status: 'BOOKED', startsAt: { gte: now } }, select: { startsAt: true } });
    if (!freeSlots(owner, booked.map((b) => b.startsAt), now).some((s) => s.getTime() === startsAt.getTime())) {
      throw AppException.conflict('That time is no longer available. Pick another one.');
    }
    if (await this.prisma.meeting.count({ where: { leadId: e.leadId, status: 'BOOKED', startsAt: { gt: now } } })) throw AppException.conflict('You already have a call booked');
    return this.record({ leadId: e.leadId, userId: owner.id, startsAt, endsAt: new Date(startsAt.getTime() + SLOT_MINUTES * 60_000), provider: 'native', externalId: null });
  }

  /** Cal.com webhook. Bookings are matched to leads by the attendee's email. */
  async calcom(rawBody: Buffer, signature: string | undefined) {
    const secret = this.env.CALCOM_WEBHOOK_SECRET;
    if (!secret || !validCalSignature(secret, rawBody, signature)) throw AppException.unauthenticated('Invalid Cal.com signature');
    const event = JSON.parse(rawBody.toString('utf8')) as {
      triggerEvent?: string;
      payload?: { uid?: string; startTime?: string; endTime?: string; attendees?: Array<{ email?: string }>; organizer?: { email?: string } };
    };
    const p = event.payload ?? {};
    if (!p.uid) return { status: 'ignored' };
    if (event.triggerEvent === 'BOOKING_CANCELLED') {
      const res = await this.prisma.meeting.updateMany({ where: { externalId: `calcom:${p.uid}` }, data: { status: 'CANCELLED' } });
      return { status: res.count ? 'cancelled' : 'ignored' };
    }
    if (event.triggerEvent !== 'BOOKING_CREATED' || !p.startTime || !p.endTime) return { status: 'ignored' };
    const emails = (p.attendees ?? []).map((a) => a.email?.trim().toLowerCase()).filter((x): x is string => !!x);
    const lead = emails.length ? await this.prisma.lead.findFirst({ where: { emailNormalized: { in: emails } } }) : null;
    if (!lead) return { status: 'unknown_attendee' };
    const rep = p.organizer?.email ? await this.prisma.user.findFirst({ where: { email: { equals: p.organizer.email, mode: 'insensitive' } }, select: { id: true } }) : null;
    return this.record({ leadId: lead.id, userId: rep?.id ?? lead.ownerId, startsAt: new Date(p.startTime), endsAt: new Date(p.endTime), provider: 'calcom', externalId: `calcom:${p.uid}` });
  }

  private async record(m: { leadId: string; userId: string | null; startsAt: Date; endsAt: Date; provider: string; externalId: string | null }) {
    let meeting;
    try {
      meeting = await this.prisma.$transaction(async (tx) => {
        const created = await tx.meeting.create({ data: m });
        await tx.enrollment.updateMany({ where: { leadId: m.leadId, status: { in: ['ACTIVE', 'REPLIED'] } }, data: { status: 'BOOKED', stopReason: 'Call booked', endedAt: new Date(), nextRunAt: null } });
        await tx.activity.create({ data: { leadId: m.leadId, type: 'MEETING_BOOKED', payload: { meetingId: created.id, startsAt: m.startsAt.toISOString(), provider: m.provider } } });
        return created;
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        if (m.externalId) return { status: 'duplicate' };
        throw AppException.conflict('That time was just taken. Pick another one.');
      }
      throw err;
    }
    const lead = await this.prisma.lead.findUniqueOrThrow({ where: { id: m.leadId }, select: { stage: true } });
    if (lead.stage === 'NEW' || lead.stage === 'CONTACTED') await this.leads.changeStage(m.leadId, 'QUALIFIED', null);
    await this.events.publish('lead.meeting_booked', m.leadId, { meetingId: meeting.id, startsAt: m.startsAt.toISOString(), provider: m.provider });
    this.logger.log({ leadId: m.leadId, meetingId: meeting.id }, 'Meeting booked');
    return { status: 'booked', meeting: { id: meeting.id, startsAt: meeting.startsAt, endsAt: meeting.endsAt } };
  }
}
