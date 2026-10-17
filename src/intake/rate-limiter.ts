import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { AppException } from '../common/app-exception';
import { ENV, type Env } from '../config/env';
import { RedisService } from '../redis/redis.service';
import { ERROR_CODES } from '../shared';

/**
 * Fixed-window limiter in Redis keyed by source key + client IP, so the limit holds
 * across every API replica (an in-memory throttler would multiply it per replica).
 */
@Injectable()
export class IntakeRateLimiter {
  constructor(
    private readonly redis: RedisService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async check(sourceKey: string, ip: string) {
    const window = Math.floor(Date.now() / 60_000);
    const key = this.redis.key('rl', 'intake', sourceKey, ip, String(window));
    const [[, count]] = (await this.redis.client.multi().incr(key).expire(key, 61).exec()) as [[null, number], unknown];
    if (count > this.env.INTAKE_RATE_LIMIT_PER_MINUTE) {
      throw new AppException(ERROR_CODES.RATE_LIMITED, 'Too many submissions, try again in a minute', HttpStatus.TOO_MANY_REQUESTS, {
        retryAfterSeconds: 60 - (Math.floor(Date.now() / 1000) % 60),
      });
    }
  }
}
