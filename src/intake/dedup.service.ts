import { Injectable } from '@nestjs/common';
import type { Lead, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { companyDomain, normalizeEmail, normalizeName, normalizePhone, type LeadInput } from '../shared';

export interface UpsertResult {
  lead: Lead;
  created: boolean;
  matchedOn?: 'email' | 'domain+name';
}

const MERGEABLE = ['firstName', 'lastName', 'phone', 'title', 'companyName', 'message', 'country'] as const;

/**
 * Creates a lead or merges a duplicate into the existing one, atomically.
 *
 * Duplicate = same normalised email, or same company domain + first + last name.
 * Advisory transaction locks on both keys serialise concurrent intakes of the same
 * person, and the unique `email_normalized` index is the final backstop.
 */
@Injectable()
export class DedupService {
  constructor(private readonly prisma: PrismaService) {}

  upsert(input: LeadInput, meta: { source: string; sourceId: string; correlationId: string; intakeEventId: string }) {
    const emailNormalized = normalizeEmail(input.email);
    const domain = companyDomain(input.email);
    const first = normalizeName(input.firstName);
    const last = normalizeName(input.lastName);
    const nameKey = domain && first && last ? `n:${domain}|${first}|${last}` : null;
    // Always lock in the same order to avoid deadlocks between concurrent intakes.
    const lockKeys = [`e:${emailNormalized}`, ...(nameKey ? [nameKey] : [])].sort();

    return this.prisma.$transaction(async (tx): Promise<UpsertResult> => {
      for (const key of lockKeys) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;

      let existing = await tx.lead.findUnique({ where: { emailNormalized } });
      let matchedOn: UpsertResult['matchedOn'] = existing ? 'email' : undefined;
      if (!existing && nameKey) {
        existing = await tx.lead.findFirst({
          where: {
            domain,
            firstName: { equals: input.firstName!, mode: 'insensitive' },
            lastName: { equals: input.lastName!, mode: 'insensitive' },
          },
          orderBy: { createdAt: 'asc' },
        });
        if (existing) matchedOn = 'domain+name';
      }

      if (existing) {
        // Fill gaps only; never overwrite what sales already has.
        const patch: Prisma.LeadUpdateInput = {};
        for (const f of MERGEABLE) if (!existing[f] && input[f]) (patch as Record<string, unknown>)[f] = input[f];
        if (patch.phone || patch.country) {
          const e164 = normalizePhone((patch.phone as string | undefined) ?? existing.phone, (patch.country as string | undefined) ?? existing.country);
          if (e164 && !existing.phoneE164) patch.phoneE164 = e164;
        }
        // Consent can be given on a later form; it is never withdrawn by one (only by STOP).
        if (input.messagingConsent && !existing.messagingConsent) patch.messagingConsent = true;
        const lead = Object.keys(patch).length ? await tx.lead.update({ where: { id: existing.id }, data: patch }) : existing;
        await tx.activity.create({
          data: {
            leadId: existing.id,
            type: 'DUPLICATE_MERGED',
            payload: { matchedOn, source: meta.source, intakeEventId: meta.intakeEventId, email: input.email, filled: Object.keys(patch) },
          },
        });
        return { lead, created: false, matchedOn };
      }

      const lead = await tx.lead.create({
        data: {
          email: input.email.trim(),
          emailNormalized,
          firstName: input.firstName,
          lastName: input.lastName,
          phone: input.phone,
          phoneE164: normalizePhone(input.phone, input.country),
          messagingConsent: input.messagingConsent,
          title: input.title,
          companyName: input.companyName,
          message: input.message,
          country: input.country,
          domain,
          source: meta.source,
          sourceId: meta.sourceId,
          correlationId: meta.correlationId,
        },
      });
      await tx.activity.create({ data: { leadId: lead.id, type: 'CREATED', payload: { source: meta.source, intakeEventId: meta.intakeEventId } } });
      return { lead, created: true };
    });
  }
}
