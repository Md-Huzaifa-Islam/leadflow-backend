import { Body, Controller, Headers, HttpCode, Param, Post, Req } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { ClientIp, Public } from '../common/decorators';
import type { AppRequest } from '../common/request-context';
import { IntakeService } from './intake.service';
import { IntakeRateLimiter } from './rate-limiter';

const idempotencyHeader = ApiHeader({ name: 'Idempotency-Key', required: false, description: 'Repeat-safe submissions: the same key returns the original result.' });

@ApiTags('intake')
@Public()
@SkipThrottle()
@Controller('intake')
export class IntakeController {
  constructor(
    private readonly intake: IntakeService,
    private readonly limiter: IntakeRateLimiter,
  ) {}

  @Post('form/:key')
  @HttpCode(202)
  @idempotencyHeader
  @ApiOperation({ summary: 'Public form submission (JSON or urlencoded). Responds 202; processing is async.' })
  async form(
    @Param('key') key: string,
    @Body() body: Record<string, unknown>,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @ClientIp() ip: string,
    @Req() req: AppRequest,
  ) {
    await this.limiter.check(key, ip);
    const source = await this.intake.findSource(key, ['FORM']);
    return this.intake.accept(source, body ?? {}, { ip, correlationId: String(req.id), idempotencyKey: idempotencyKey?.slice(0, 200) });
  }

  @Post('webhook/:key')
  @HttpCode(202)
  @idempotencyHeader
  @ApiOperation({ summary: 'Generic webhook; fields are mapped with the source’s JSON-path field map.' })
  async webhook(
    @Param('key') key: string,
    @Body() body: Record<string, unknown>,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @ClientIp() ip: string,
    @Req() req: AppRequest,
  ) {
    await this.limiter.check(key, ip);
    const source = await this.intake.findSource(key, ['WEBHOOK']);
    return this.intake.accept(source, body ?? {}, { ip, correlationId: String(req.id), idempotencyKey: idempotencyKey?.slice(0, 200) });
  }
}
