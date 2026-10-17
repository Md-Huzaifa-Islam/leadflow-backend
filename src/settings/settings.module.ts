import { Module } from '@nestjs/common';
import { RoutingModule } from '../routing/routing.module';
import { IntakeSourcesController } from './intake-sources.controller';
import { ScoringProfileController } from './scoring-profile.controller';
import { TeamsController } from './teams.controller';
import { UsersController } from './users.controller';
import { WebhooksController } from './webhooks.controller';

@Module({
  imports: [RoutingModule],
  controllers: [ScoringProfileController, UsersController, TeamsController, IntakeSourcesController, WebhooksController],
})
export class SettingsModule {}
