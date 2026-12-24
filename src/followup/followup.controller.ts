import { Body, Controller, Delete, Get, Header, HttpCode, Inject, Param, ParseUUIDPipe, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiExcludeEndpoint, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { AppException } from '../common/app-exception';
import { CurrentUser, Public, Roles } from '../common/decorators';
import type { AuthUser } from '../common/request-context';
import { ENV, type Env } from '../config/env';
import { MessagingProvider } from '../messaging/messaging.provider';
import { validTwilioSignature } from '../messaging/twilio.provider';
import { PrismaService } from '../prisma/prisma.service';
import { bookSchema, followupSettingsSchema, normalizePhone, sendMessageSchema, sequencePatchSchema, sequenceSchema, simulateInboundSchema } from '../shared';
import { BookingService } from './booking.service';
import { FollowupService, parseSteps } from './followup.service';

class SendMessageDto extends createZodDto(sendMessageSchema) {}
class SimulateDto extends createZodDto(simulateInboundSchema) {}
class EnrollDto extends createZodDto(z.object({ sequenceId: z.string().uuid().optional() })) {}
class SequenceDto extends createZodDto(sequenceSchema) {}
class SequencePatchDto extends createZodDto(sequencePatchSchema) {}
class SettingsPatchDto extends createZodDto(followupSettingsSchema.partial()) {}
class BookDto extends createZodDto(bookSchema) {}
class StatsQueryDto extends createZodDto(z.object({ days: z.coerce.number().int().min(1).max(365).default(30) })) {}

@ApiTags('follow-up')
@Controller('leads/:id')
export class LeadConversationController {
  constructor(private readonly followup: FollowupService) {}

  @Get('conversation')
  @ApiOperation({ summary: 'Messages, follow-up status and meetings of a lead.' })
  conversation(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.followup.conversation(id, user);
  }

  @Post('messages')
  @ApiOperation({ summary: 'Send a message to the lead by hand (stops the automatic sequence).' })
  send(@Param('id', ParseUUIDPipe) id: string, @Body() body: SendMessageDto, @CurrentUser() user: AuthUser) {
    return this.followup.sendRepMessage(id, body.body, user);
  }

  @Post('messages/simulate-inbound')
  @ApiOperation({ summary: 'Mock provider only: play the lead and reply.' })
  simulate(@Param('id', ParseUUIDPipe) id: string, @Body() body: SimulateDto, @CurrentUser() user: AuthUser) {
    return this.followup.simulateInbound(id, body.body, user);
  }

  @Post('followup')
  @ApiOperation({ summary: 'Start a follow-up sequence now (the first enabled one for the tier, or the one given).' })
  enroll(@Param('id', ParseUUIDPipe) id: string, @Body() body: EnrollDto, @CurrentUser() user: AuthUser) {
    return this.followup.enroll(id, { manual: { actor: user, sequenceId: body.sequenceId } });
  }

  @Delete('followup')
  @HttpCode(200)
  stop(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.followup.stop(id, user);
  }
}

@ApiTags('follow-up')
@Controller('sequences')
export class SequencesController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async list() {
    const rows = await this.prisma.sequence.findMany({ orderBy: { createdAt: 'asc' } });
    const counts = await this.prisma.enrollment.groupBy({ by: ['sequenceId', 'status'], _count: true });
    return rows.map((s) => {
      const mine = counts.filter((c) => c.sequenceId === s.id);
      const n = (st?: string) => mine.filter((c) => !st || c.status === st).reduce((a, c) => a + c._count, 0);
      return { ...s, steps: parseSteps(s.steps), stats: { enrolled: n(), active: n('ACTIVE'), replied: n('REPLIED') + n('BOOKED'), booked: n('BOOKED') } };
    });
  }

  @Post()
  @Roles('ADMIN')
  create(@Body() body: SequenceDto) {
    return this.prisma.sequence.create({ data: body });
  }

  @Patch(':sid')
  @Roles('ADMIN')
  async patch(@Param('sid', ParseUUIDPipe) sid: string, @Body() body: SequencePatchDto) {
    const existing = await this.prisma.sequence.findUnique({ where: { id: sid } });
    if (!existing) throw AppException.notFound('Sequence');
    const merged = sequenceSchema.safeParse({ ...existing, steps: parseSteps(existing.steps), ...body });
    if (!merged.success) throw AppException.badRequest('Invalid sequence', { issues: merged.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    // Running enrolments keep their step index; changed steps apply from the next one they reach.
    return this.prisma.sequence.update({ where: { id: sid }, data: merged.data });
  }

  @Delete(':sid')
  @Roles('ADMIN')
  @HttpCode(204)
  async remove(@Param('sid', ParseUUIDPipe) sid: string) {
    if (await this.prisma.enrollment.count({ where: { sequenceId: sid } })) {
      throw AppException.conflict('Leads went through this sequence; disable it instead to keep their history');
    }
    await this.prisma.sequence.delete({ where: { id: sid } }).catch(() => {
      throw AppException.notFound('Sequence');
    });
  }
}

@ApiTags('follow-up')
@Controller('followup')
export class FollowupSettingsController {
  constructor(
    private readonly followup: FollowupService,
    private readonly messaging: MessagingProvider,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Get('settings')
  async get() {
    return { ...(await this.followup.settings()), messagingProvider: this.messaging.name, bookingProvider: this.env.BOOKING_PROVIDER };
  }

  @Patch('settings')
  @Roles('ADMIN')
  patch(@Body() body: SettingsPatchDto) {
    return this.followup.updateSettings(body);
  }

  @Get('stats')
  @Roles('ADMIN', 'MANAGER')
  stats(@Query() q: StatsQueryDto) {
    return this.followup.stats(q.days);
  }
}

@ApiTags('public')
@Controller('public/book')
export class PublicBookingController {
  constructor(private readonly booking: BookingService) {}

  @Public()
  @Get(':token')
  page(@Param('token') token: string) {
    return this.booking.page(token);
  }

  @Public()
  @Post(':token')
  book(@Param('token') token: string, @Body() body: BookDto) {
    return this.booking.book(token, body.startsAt);
  }
}

/** Inbound provider webhooks. Each verifies the provider's signature before reading anything. */
@ApiTags('public')
@Controller('inbound')
export class ProviderWebhooksController {
  constructor(
    private readonly followup: FollowupService,
    private readonly booking: BookingService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  private verifyTwilio(req: Request) {
    const token = this.env.TWILIO_AUTH_TOKEN;
    if (!token) throw AppException.conflict('Twilio is not configured');
    const params = Object.fromEntries(Object.entries((req.body ?? {}) as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
    const url = `${this.env.PUBLIC_API_URL}${req.originalUrl}`;
    if (!validTwilioSignature(token, url, params, req.header('x-twilio-signature'))) throw AppException.forbidden('Invalid Twilio signature');
    return params;
  }

  @Public()
  @Post('twilio/messages')
  @HttpCode(200)
  @Header('content-type', 'text/xml')
  @ApiExcludeEndpoint()
  async twilioMessage(@Req() req: Request) {
    const p = this.verifyTwilio(req);
    const whatsapp = (p.From ?? '').startsWith('whatsapp:');
    const from = normalizePhone((p.From ?? '').replace(/^whatsapp:/, ''));
    if (from && p.MessageSid) await this.followup.handleInbound({ from, body: p.Body ?? '', channel: whatsapp ? 'WHATSAPP' : 'SMS', providerId: p.MessageSid });
    // Empty TwiML: no automatic reply from Twilio.
    return '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';
  }

  @Public()
  @Post('twilio/status')
  @HttpCode(204)
  @ApiExcludeEndpoint()
  async twilioStatus(@Req() req: Request) {
    const p = this.verifyTwilio(req);
    if (p.MessageSid && p.MessageStatus) await this.followup.updateStatus(p.MessageSid, p.MessageStatus, p.ErrorCode);
  }

  @Public()
  @Post('calcom')
  @HttpCode(200)
  @ApiExcludeEndpoint()
  calcom(@Req() req: Request & { rawBody?: Buffer }) {
    if (!req.rawBody) throw AppException.badRequest('Missing body');
    return this.booking.calcom(req.rawBody, req.header('x-cal-signature-256'));
  }
}
