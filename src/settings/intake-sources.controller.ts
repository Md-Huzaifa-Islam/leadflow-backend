import { Body, Controller, Delete, Get, HttpCode, Inject, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { AppException } from '../common/app-exception';
import { Roles } from '../common/decorators';
import { ENV, type Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { intakeSourcePatchSchema, intakeSourceSchema } from '../shared';
import { embedSnippet } from './embed-snippet';

class SourceDto extends createZodDto(intakeSourceSchema) {}
class SourcePatchDto extends createZodDto(intakeSourcePatchSchema) {}

@ApiTags('settings')
@Roles('ADMIN', 'MANAGER')
@Controller('intake-sources')
export class IntakeSourcesController {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Get()
  async list() {
    const sources = await this.prisma.intakeSource.findMany({ orderBy: { createdAt: 'asc' }, include: { _count: { select: { leads: true, events: true } } } });
    return sources.map((s) => ({ ...s, endpoint: this.endpoint(s.type, s.key) }));
  }

  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string) {
    const source = await this.prisma.intakeSource.findUnique({ where: { id } });
    if (!source) throw AppException.notFound('Intake source');
    return { ...source, endpoint: this.endpoint(source.type, source.key) };
  }

  @Get(':id/embed')
  @ApiOperation({ summary: 'Copy-paste HTML form that posts to this source (FORM sources).' })
  async embed(@Param('id', ParseUUIDPipe) id: string) {
    const source = await this.prisma.intakeSource.findUnique({ where: { id } });
    if (!source) throw AppException.notFound('Intake source');
    if (source.type !== 'FORM') throw AppException.badRequest('Only form sources have an embed snippet');
    const endpoint = this.endpoint(source.type, source.key)!;
    return { endpoint, html: embedSnippet(endpoint, source.name) };
  }

  @Post()
  @Roles('ADMIN')
  async create(@Body() body: SourceDto) {
    const source = await this.prisma.intakeSource.create({ data: body });
    return { ...source, endpoint: this.endpoint(source.type, source.key) };
  }

  @Patch(':id')
  @Roles('ADMIN')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() body: SourcePatchDto) {
    const source = await this.prisma.intakeSource.update({ where: { id }, data: body });
    return { ...source, endpoint: this.endpoint(source.type, source.key) };
  }

  /** Sources with history are deactivated instead, so their raw events stay replayable. */
  @Delete(':id')
  @Roles('ADMIN')
  @HttpCode(204)
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    const events = await this.prisma.intakeEvent.count({ where: { sourceId: id } });
    if (events) await this.prisma.intakeSource.update({ where: { id }, data: { active: false } });
    else await this.prisma.intakeSource.delete({ where: { id } });
  }

  private endpoint(type: string, key: string) {
    if (type === 'CSV') return null;
    return `${this.env.PUBLIC_API_URL}/api/v1/intake/${type === 'FORM' ? 'form' : 'webhook'}/${key}`;
  }
}
