import { randomBytes } from 'node:crypto';
import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { AppException } from '../common/app-exception';
import { Roles } from '../common/decorators';
import { PrismaService } from '../prisma/prisma.service';
import { webhookEndpointPatchSchema, webhookEndpointSchema } from '../shared';

class WebhookDto extends createZodDto(webhookEndpointSchema) {}
class WebhookPatchDto extends createZodDto(webhookEndpointPatchSchema) {}

const newSecret = () => `whsec_${randomBytes(24).toString('base64url')}`;
/** The secret is shown once on creation / rotation; afterwards only a hint. */
const mask = <T extends { secret: string }>({ secret, ...rest }: T) => ({ ...rest, secretHint: `${secret.slice(0, 10)}…` });

@ApiTags('settings')
@Roles('ADMIN')
@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async list() {
    const endpoints = await this.prisma.webhookEndpoint.findMany({ orderBy: { createdAt: 'asc' }, include: { _count: { select: { deliveries: true } } } });
    return endpoints.map(mask);
  }

  @Post()
  async create(@Body() body: WebhookDto) {
    return this.prisma.webhookEndpoint.create({ data: { ...body, secret: newSecret() } });
  }

  @Patch(':id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() body: WebhookPatchDto) {
    return mask(await this.prisma.webhookEndpoint.update({ where: { id }, data: body }));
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
  }

  @Get(':id/deliveries')
  @ApiOperation({ summary: 'Latest 50 deliveries for an endpoint (status, attempts, last error).' })
  async deliveries(@Param('id', ParseUUIDPipe) id: string) {
    const endpoint = await this.prisma.webhookEndpoint.findUnique({ where: { id }, select: { id: true } });
    if (!endpoint) throw AppException.notFound('Webhook endpoint');
    return this.prisma.webhookDelivery.findMany({ where: { endpointId: id }, orderBy: { createdAt: 'desc' }, take: 50 });
  }
}
