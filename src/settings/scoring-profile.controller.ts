import { Body, Controller, Get, Put } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Prisma } from '@prisma/client';
import { createZodDto } from 'nestjs-zod';
import { Roles } from '../common/decorators';
import { PrismaService } from '../prisma/prisma.service';
import { AssignmentService } from '../routing/assignment.service';
import { PROMPT_VERSION } from '../scoring/prompt';
import { DEFAULT_ICP } from '../scoring/scorer.service';
import { scoringProfileSchema } from '../shared';

class ScoringProfileDto extends createZodDto(scoringProfileSchema) {}

@ApiTags('settings')
@Controller('scoring-profile')
export class ScoringProfileController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly assignments: AssignmentService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Ideal customer profile injected into the scoring prompt, plus the HOT-lead SLA.' })
  async get() {
    const row = await this.prisma.scoringProfile.findFirst({ orderBy: { updatedAt: 'desc' } });
    const profile = row ?? { ...DEFAULT_ICP, promptVersion: PROMPT_VERSION };
    return {
      industries: profile.industries,
      sizes: profile.sizes,
      countries: profile.countries,
      keywords: profile.keywords,
      promptVersion: profile.promptVersion,
      slaHotMinutes: await this.assignments.slaMinutes(),
    };
  }

  @Put()
  @Roles('ADMIN')
  async put(@Body() body: ScoringProfileDto) {
    const { slaHotMinutes, ...icp } = body;
    const row = await this.prisma.scoringProfile.findFirst({ orderBy: { updatedAt: 'desc' } });
    if (row) await this.prisma.scoringProfile.update({ where: { id: row.id }, data: icp });
    else await this.prisma.scoringProfile.create({ data: { ...icp, promptVersion: PROMPT_VERSION } });
    if (slaHotMinutes) {
      await this.prisma.setting.upsert({
        where: { key: 'slaHotMinutes' },
        create: { key: 'slaHotMinutes', value: slaHotMinutes as Prisma.InputJsonValue },
        update: { value: slaHotMinutes as Prisma.InputJsonValue },
      });
    }
    return this.get();
  }
}
