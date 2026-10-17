import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Prisma } from '@prisma/client';
import { createZodDto } from 'nestjs-zod';
import { AppException } from '../common/app-exception';
import { CurrentUser, Roles } from '../common/decorators';
import type { AuthUser } from '../common/request-context';
import { PrismaService } from '../prisma/prisma.service';
import { activityInputSchema, bulkActionSchema, leadFiltersSchema, leadListQuerySchema, leadPatchSchema, reassignSchema, savedViewSchema } from '../shared';
import { LeadsService } from './leads.service';

class LeadListQueryDto extends createZodDto(leadListQuerySchema) {}
class LeadFiltersDto extends createZodDto(leadFiltersSchema) {}
class LeadPatchDto extends createZodDto(leadPatchSchema) {}
class ActivityDto extends createZodDto(activityInputSchema) {}
class ReassignDto extends createZodDto(reassignSchema) {}
class BulkDto extends createZodDto(bulkActionSchema) {}
class SavedViewDto extends createZodDto(savedViewSchema) {}

@ApiTags('leads')
@Controller('leads')
export class LeadsController {
  constructor(private readonly leads: LeadsService) {}

  @Get()
  @ApiOperation({ summary: 'Leads table: filters, search, sort, pagination. Reps only see their own leads.' })
  list(@Query() query: LeadListQueryDto, @CurrentUser() user: AuthUser) {
    return this.leads.list(query, user);
  }

  @Get('pipeline')
  @ApiOperation({ summary: 'Pipeline board: count and latest leads per stage.' })
  pipeline(@Query() filters: LeadFiltersDto, @CurrentUser() user: AuthUser) {
    return this.leads.pipeline(filters, user);
  }

  @Post('bulk')
  @HttpCode(200)
  @ApiOperation({ summary: 'Bulk reassign (managers) or stage change; returns a per-lead result.' })
  bulk(@Body() body: BulkDto, @CurrentUser() user: AuthUser) {
    return this.leads.bulk(body, user);
  }

  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.leads.get(id, user);
  }

  @Patch(':id')
  patch(@Param('id', ParseUUIDPipe) id: string, @Body() body: LeadPatchDto, @CurrentUser() user: AuthUser) {
    return this.leads.patch(id, body, user);
  }

  @Post(':id/activities')
  addActivity(@Param('id', ParseUUIDPipe) id: string, @Body() body: ActivityDto, @CurrentUser() user: AuthUser) {
    return this.leads.addActivity(id, body, user);
  }

  @Post(':id/reassign')
  @HttpCode(200)
  @Roles('ADMIN', 'MANAGER')
  @ApiOperation({ summary: 'Reassign to a given rep, or let the routing rules pick another eligible rep.' })
  async reassign(@Param('id', ParseUUIDPipe) id: string, @Body() body: ReassignDto, @CurrentUser() user: AuthUser) {
    const result = await this.leads.reassign(id, body.userId, user);
    if (result.status === 'skipped' || result.status === 'no_alternative' || result.status === 'unassigned') {
      throw AppException.conflict(result.reason, { status: result.status });
    }
    return result;
  }

  @Post(':id/rescore')
  @HttpCode(202)
  rescore(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.leads.rescore(id, user);
  }
}

@ApiTags('leads')
@Controller('saved-views')
export class SavedViewsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.prisma.savedView.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'asc' } });
  }

  @Post()
  create(@Body() body: SavedViewDto, @CurrentUser() user: AuthUser) {
    return this.prisma.savedView.create({ data: { userId: user.id, name: body.name, filters: body.filters as Prisma.InputJsonValue } });
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    const { count } = await this.prisma.savedView.deleteMany({ where: { id, userId: user.id } });
    if (!count) throw AppException.notFound('Saved view');
  }
}
