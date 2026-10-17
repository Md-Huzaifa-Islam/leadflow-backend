import { Module } from '@nestjs/common';
import { RoutingModule } from '../routing/routing.module';
import { IntakeSourcesController } from './intake-sources.controller';
import { ScoringProfileController } from './scoring-profile.controller';
import { TeamsController } from './teams.controller';
import { UsersController } from './users.controller';

@Module({
  imports: [RoutingModule],
  controllers: [ScoringProfileController, UsersController, TeamsController, IntakeSourcesController],
})
export class SettingsModule {}
