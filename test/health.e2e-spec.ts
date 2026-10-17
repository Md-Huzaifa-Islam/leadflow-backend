import request from 'supertest';
import { closeApp, getApp } from './helpers';

describe('health', () => {
  afterAll(closeApp);

  it('reports liveness with a correlation id', async () => {
    const res = await request((await getApp()).getHttpServer()).get('/api/v1/health').expect(200);
    expect(res.body.status).toBe('ok');
    expect(res.headers['x-correlation-id']).toBeDefined();
  });

  it('echoes an incoming correlation id', async () => {
    const res = await request((await getApp()).getHttpServer()).get('/api/v1/health').set('x-correlation-id', 'abc-123').expect(200);
    expect(res.headers['x-correlation-id']).toBe('abc-123');
  });

  it('reports database and redis readiness', async () => {
    const res = await request((await getApp()).getHttpServer()).get('/api/v1/health/ready').expect(200);
    expect(res.body).toEqual({ status: 'ok', database: 'up', redis: 'up' });
  });

  it('serves OpenAPI docs and the standard error format', async () => {
    const server = (await getApp()).getHttpServer();
    expect((await request(server).get('/api/docs/json').expect(200)).body.info.title).toBe('LeadFlow API');
    expect((await request(server).get('/api/v1/nope').expect(404)).body.error.code).toBe('NOT_FOUND');
  });
});
