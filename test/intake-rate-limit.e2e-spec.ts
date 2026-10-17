// The limit is read when the app boots, so set it before loading anything.
process.env.INTAKE_RATE_LIMIT_PER_MINUTE = '5';
process.env.QUEUE_PREFIX = `leadflow-test-rl-${Date.now()}`;

import request from 'supertest';

const { createSources, resetDb } = require('./db') as typeof import('./db');
const { closeApp, getApp } = require('./helpers') as typeof import('./helpers');

describe('intake rate limit (per source key + IP)', () => {
  beforeAll(async () => {
    await resetDb();
    await createSources();
  });
  afterAll(closeApp);

  it('returns 429 after the limit and counts each source separately', async () => {
    const server = (await getApp()).getHttpServer();
    const post = (key: string, i: number) => request(server).post(`/api/v1/intake/form/${key}`).send({ email: `rl${i}@example.org` });
    for (let i = 0; i < 5; i++) await post('website', i).expect(202);
    const blocked = await post('website', 99).expect(429);
    expect(blocked.body.error).toMatchObject({ code: 'RATE_LIMITED', details: { retryAfterSeconds: expect.any(Number) } });
    await post('other-form', 1).expect(202);
  });
});
