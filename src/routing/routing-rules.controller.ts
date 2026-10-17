import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Prisma } from '@prisma/client';
import { createZodDto } from 'nestjs-zod';
import { AppException } from '../common/app-exception';
import { Roles } from '../common/decorators';
import { PrismaService } from '../prisma/prisma.service';
import { describeGroup, reorderSchema, routingRulePatchSchema, routingRuleSchema, simulateSchema, type ConditionGroup } from '../shared';
import { AssignmentService } from './assignment.service';

class RuleDto extends createZodDto(routingRuleSchema) {}
class RulePatchDto extends createZodDto(routingRulePatchSchema) {}
class ReorderDto extends createZodDto(reorderSchema) {}
class SimulateDto extends createZodDto(simulateSchema) {}

const withSummary = <T extends { conditions: Prisma.JsonValue }>(rule: T) => ({ ...rule, summary: describeGroup(rule.conditions as unknown as ConditionGroup) });

@ApiTags('routing')
@Roles('ADMIN', 'MANAGER')
@Controller('routing-rules')
export class RoutingRulesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly engine: AssignmentService,
  ) {}

  @Get()
  async list() {
    const rules = await this.prisma.routingRule.findMany({
      orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
      include: { team: { select: { id: true, name: true } }, _count: { select: { assignments: true } } },
    });
    return rules.map(withSummary);
  }

  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string) {
    const rule = await this.prisma.routingRule.findUnique({ where: { id }, include: { team: { select: { id: true, name: true } } } });
    if (!rule) throw AppException.notFound('Routing rule');
    return withSummary(rule);
  }

  @Post()
  @Roles('ADMIN')
  async create(@Body() body: RuleDto) {
    await this.checkTeam(body.teamId, body.strategy, body.territories);
    const last = await this.prisma.routingRule.aggregate({ _max: { priority: true } });
    const rule = await this.prisma.routingRule.create({
      data: {
        ...body,
        priority: body.priority ?? (last._max.priority ?? 0) + 1,
        conditions: body.conditions as unknown as Prisma.InputJsonValue,
        territories: body.territories ?? Prisma.JsonNull,
      },
    });
    return withSummary(rule);
  }

  @Patch(':id')
  @Roles('ADMIN')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() body: RulePatchDto) {
    const current = await this.prisma.routingRule.findUnique({ where: { id } });
    if (!current) throw AppException.notFound('Routing rule');
    if (body.teamId || body.strategy || body.territories !== undefined) {
      await this.checkTeam(body.teamId ?? current.teamId, body.strategy ?? current.strategy, body.territories === undefined ? (current.territories as Record<string, string> | null) : body.territories);
    }
    const { conditions, territories, ...rest } = body;
    const rule = await this.prisma.routingRule.update({
      where: { id },
      data: {
        ...rest,
        ...(conditions ? { conditions: conditions as unknown as Prisma.InputJsonValue } : {}),
        ...(territories !== undefined ? { territories: territories ?? Prisma.JsonNull } : {}),
      },
    });
    return withSummary(rule);
  }

  @Delete(':id')
  @Roles('ADMIN')
  @HttpCode(204)
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    await this.prisma.routingRule.delete({ where: { id } });
  }

  @Post('reorder')
  @Roles('ADMIN')
  @HttpCode(200)
  @ApiOperation({ summary: 'Sets priorities from the given order (first = evaluated first).' })
  async reorder(@Body() body: ReorderDto) {
    const ids = [...new Set(body.ids)];
    const existing = await this.prisma.routingRule.count({ where: { id: { in: ids } } });
    if (existing !== ids.length) throw AppException.badRequest('Unknown routing rule id in the list');
    await this.prisma.$transaction(ids.map((id, i) => this.prisma.routingRule.update({ where: { id }, data: { priority: i + 1 } })));
    return this.list();
  }

  @Post('simulate')
  @HttpCode(200)
  @ApiOperation({ summary: 'Dry-run a sample lead: matched rule, the rep who would get it, and why. Changes nothing.' })
  simulate(@Body() body: SimulateDto) {
    return this.engine.simulate(body);
  }

  private async checkTeam(teamId: string, strategy: string, territories?: Record<string, string> | null) {
    const team = await this.prisma.team.findUnique({ where: { id: teamId }, include: { members: { select: { userId: true } } } });
    if (!team) throw AppException.badRequest('Unknown team');
    if (strategy === 'TERRITORY') {
      const members = new Set(team.members.map((m) => m.userId));
      const outside = Object.entries(territories ?? {}).filter(([, userId]) => !members.has(userId));
      if (outside.length) throw AppException.badRequest('Territory owners must be members of the rule’s team', { countries: outside.map(([c]) => c) });
    }
  }
}
