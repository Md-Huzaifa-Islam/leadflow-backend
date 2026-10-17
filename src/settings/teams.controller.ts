import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { AppException } from '../common/app-exception';
import { Roles } from '../common/decorators';
import { PrismaService } from '../prisma/prisma.service';
import { teamSchema } from '../shared';

class TeamDto extends createZodDto(teamSchema) {}
class TeamPatchDto extends createZodDto(teamSchema.partial()) {}

const INCLUDE = {
  members: { select: { user: { select: { id: true, name: true, email: true, role: true, active: true, openLeadCount: true, maxOpenLeads: true, weight: true, timezone: true } } } },
  _count: { select: { rules: true } },
} as const;

type TeamRow = { members: Array<{ user: object }> } & Record<string, unknown>;
const shape = ({ members, ...t }: TeamRow) => ({ ...t, members: members.map((m) => m.user) });

@ApiTags('settings')
@Controller('teams')
export class TeamsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async list() {
    return (await this.prisma.team.findMany({ include: INCLUDE, orderBy: { name: 'asc' } })).map(shape);
  }

  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string) {
    const team = await this.prisma.team.findUnique({ where: { id }, include: INCLUDE });
    if (!team) throw AppException.notFound('Team');
    return shape(team);
  }

  @Post()
  @Roles('ADMIN')
  async create(@Body() body: TeamDto) {
    const team = await this.prisma.team.create({
      data: { name: body.name, members: body.memberIds ? { create: body.memberIds.map((userId) => ({ userId })) } : undefined, cursor: { create: {} } },
      include: INCLUDE,
    });
    return shape(team);
  }

  @Patch(':id')
  @Roles('ADMIN')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() body: TeamPatchDto) {
    const team = await this.prisma.$transaction(async (tx) => {
      if (body.memberIds) {
        await tx.teamMember.deleteMany({ where: { teamId: id } });
        await tx.teamMember.createMany({ data: body.memberIds.map((userId) => ({ teamId: id, userId })) });
      }
      return tx.team.update({ where: { id }, data: { name: body.name }, include: INCLUDE });
    });
    return shape(team);
  }

  @Delete(':id')
  @Roles('ADMIN')
  @HttpCode(204)
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    const rules = await this.prisma.routingRule.count({ where: { teamId: id } });
    if (rules) throw AppException.conflict('Remove or retarget the routing rules that use this team first', { rules });
    await this.prisma.team.delete({ where: { id } });
  }
}
