import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { hashPassword } from '../auth/password';
import { AppException } from '../common/app-exception';
import { CurrentUser, Roles } from '../common/decorators';
import type { AuthUser } from '../common/request-context';
import { PrismaService } from '../prisma/prisma.service';
import { userPatchSchema, userSchema } from '../shared';

class UserDto extends createZodDto(userSchema) {}
class UserPatchDto extends createZodDto(userPatchSchema) {}

export const USER_SELECT = {
  id: true,
  email: true,
  name: true,
  role: true,
  active: true,
  maxOpenLeads: true,
  openLeadCount: true,
  timezone: true,
  workStart: true,
  workEnd: true,
  workDays: true,
  weight: true,
  createdAt: true,
  teams: { select: { team: { select: { id: true, name: true } } } },
} as const;

type UserRow = { teams: Array<{ team: { id: string; name: string } }> } & Record<string, unknown>;
const shape = ({ teams, ...u }: UserRow) => ({ ...u, teams: teams.map((t) => t.team) });

@ApiTags('settings')
@Controller('users')
export class UsersController {
  constructor(private readonly prisma: PrismaService) {}

  /** Every signed-in user may list the team (owner pickers, filters). */
  @Get()
  async list() {
    const users = await this.prisma.user.findMany({ select: USER_SELECT, orderBy: [{ role: 'asc' }, { name: 'asc' }] });
    return users.map(shape);
  }

  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string) {
    const user = await this.prisma.user.findUnique({ where: { id }, select: USER_SELECT });
    if (!user) throw AppException.notFound('User');
    return shape(user);
  }

  @Post()
  @Roles('ADMIN')
  async create(@Body() body: UserDto) {
    const { password, teamIds, ...data } = body;
    const user = await this.prisma.user.create({
      data: { ...data, passwordHash: await hashPassword(password), teams: teamIds ? { create: teamIds.map((teamId) => ({ teamId })) } : undefined },
      select: USER_SELECT,
    });
    return shape(user);
  }

  @Patch(':id')
  @Roles('ADMIN')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() body: UserPatchDto, @CurrentUser() me: AuthUser) {
    const { password, teamIds, ...data } = body;
    if (id === me.id && (data.active === false || (data.role && data.role !== 'ADMIN'))) {
      throw AppException.badRequest('You cannot deactivate or demote yourself');
    }
    const user = await this.prisma.$transaction(async (tx) => {
      if (teamIds) {
        await tx.teamMember.deleteMany({ where: { userId: id } });
        await tx.teamMember.createMany({ data: teamIds.map((teamId) => ({ teamId, userId: id })) });
      }
      return tx.user.update({ where: { id }, data: { ...data, ...(password ? { passwordHash: await hashPassword(password) } : {}) }, select: USER_SELECT });
    });
    return shape(user);
  }

  /** Users are deactivated, never deleted: their assignment history stays intact. */
  @Delete(':id')
  @Roles('ADMIN')
  @HttpCode(200)
  @ApiOperation({ summary: 'Deactivates the user (routing skips them; open leads keep their owner until reassigned).' })
  async deactivate(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() me: AuthUser) {
    if (id === me.id) throw AppException.badRequest('You cannot deactivate yourself');
    return shape(await this.prisma.user.update({ where: { id }, data: { active: false }, select: USER_SELECT }));
  }
}
