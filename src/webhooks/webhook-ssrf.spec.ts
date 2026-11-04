import { resolvesToPublic } from './webhook-delivery.service';

describe('resolvesToPublic (webhook SSRF guard)', () => {
  it.each([
    'http://127.0.0.1:4000/api/v1/health',
    'http://localhost/',
    'http://10.0.0.5/hook',
    'http://172.18.0.2:6379/',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]/',
    'http://[fd00::1]/',
    'not a url',
  ])('rejects %s', async (url) => {
    await expect(resolvesToPublic(url)).resolves.toBe(false);
  });

  it('accepts a public IP literal', async () => {
    await expect(resolvesToPublic('https://93.184.215.14/hook')).resolves.toBe(true);
  });
});
