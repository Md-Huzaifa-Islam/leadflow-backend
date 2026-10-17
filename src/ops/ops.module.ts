import { Module } from '@nestjs/common';
import { IntakeModule } from '../intake/intake.module';
import { OpsController } from './ops.controller';

@Module({ imports: [IntakeModule], controllers: [OpsController] })
export class OpsModule {}
