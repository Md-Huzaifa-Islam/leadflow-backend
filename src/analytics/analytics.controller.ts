import { Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { AppException } from '../common/app-exception';
import { Roles } from '../common/decorators';
import { analyticsQuerySchema } from '../shared';
import { AnalyticsService } from './analytics.service';

class AnalyticsQueryDto extends createZodDto(analyticsQuerySchema) {}

@ApiTags('analytics')
@Roles('ADMIN', 'MANAGER')
@Controller('analytics')
export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsService) {}

  @Get('overview')
  @ApiOperation({ summary: 'Leads per day by source, tiers, speed-to-lead, workload, conversion, assignment latency.' })
  overview(@Query() q: AnalyticsQueryDto) {
    if (q.from && q.to && q.from > q.to) throw AppException.badRequest('`from` must be before `to`');
    if (q.from && q.to && q.to.getTime() - q.from.getTime() > 366 * 24 * 3600 * 1000) throw AppException.badRequest('Choose a range of at most a year');
    return this.analytics.overview(q.from, q.to);
  }
}
