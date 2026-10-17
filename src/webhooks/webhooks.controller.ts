import { randomBytes } from 'node:crypto';
import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { AppException } from '../common/app-exception';
import { Roles } from '../common/decorators';
import { EventsService } from '../events/events.service';
import { PrismaService } from '../prisma/prisma.service';
import { webhookEndpointPatchSchema, webhookEndpointSchema } from '../shared';
import { WebhookDeliveryService } from './webhook-delivery.service';

class WebhookDto extends createZodDto(webhookEndpointSchema) {}
class WebhookPatchDto extends createZodDto(webhookEndpointPatchSchema) {}

const newSecret = () => `whsec_${randomBytes(24).toString('base64url')}`;
/** The secret is shown once on creation / rotation; afterwards only a hint. */
const mask = <T extends { secret: string }>({ secret, ...rest }: T) => ({ ...rest, secretHint: `${secret.slice(0, 10)}…` });

@ApiTags('settings')
@Roles('ADMIN')
@Controller('webhooks')
export class WebhooksController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly deliveryService: WebhookDeliveryService,
    private readonly events: EventsService,
  ) {}

  @Get()
  async list() {
    const endpoints = await this.prisma.webhookEndpoint.findMany({ orderBy: { createdAt: 'asc' }, include: { _count: { select: { deliveries: true } } } });
    return endpoints.map(mask);
  }

  @Post()
  async create(@Body() body: WebhookDto) {
    const endpoint = await this.prisma.webhookEndpoint.create({ data: { ...body, secret: newSecret() } });
    this.events.invalidateSubscriptions();
    return endpoint;
  }

  @Patch(':id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() body: WebhookPatchDto) {
    const endpoint = await this.prisma.webhookEndpoint.update({ where: { id }, data: body });
    this.events.invalidateSubscriptions();
    return mask(endpoint);
  }

  @Post(':id/rotate-secret')
  @HttpCode(200)
  rotate(@Param('id', ParseUUIDPipe) id: string) {
    return this.prisma.webhookEndpoint.update({ where: { id }, data: { secret: newSecret() } });
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    await this.prisma.webhookEndpoint.delete({ where: { id } });
    this.events.invalidateSubscriptions();
  }

  @Post(':id/test')
  @HttpCode(202)
  @ApiOperation({ summary: 'Sends a signed `webhook.test` event to the endpoint.' })
  async test(@Param('id', ParseUUIDPipe) id: string) {
    const endpoint = await this.prisma.webhookEndpoint.findUnique({ where: { id }, select: { id: true } });
    if (!endpoint) throw AppException.notFound('Webhook endpoint');
    return this.deliveryService.sendTest(id);
  }

  @Post('deliveries/:deliveryId/redeliver')
  @HttpCode(202)
  async redeliver(@Param('deliveryId', ParseUUIDPipe) deliveryId: string) {
    const delivery = await this.prisma.webhookDelivery.findUnique({ where: { id: deliveryId }, select: { id: true } });
    if (!delivery) throw AppException.notFound('Webhook delivery');
    await this.deliveryService.redeliver(deliveryId);
    return { id: deliveryId, status: 'PENDING' };
  }

  @Get(':id/deliveries')
  @ApiOperation({ summary: 'Latest 50 deliveries for an endpoint (status, attempts, last error).' })
  async deliveries(@Param('id', ParseUUIDPipe) id: string) {
    const endpoint = await this.prisma.webhookEndpoint.findUnique({ where: { id }, select: { id: true } });
    if (!endpoint) throw AppException.notFound('Webhook endpoint');
    return this.prisma.webhookDelivery.findMany({ where: { endpointId: id }, orderBy: { createdAt: 'desc' }, take: 50 });
  }
}
