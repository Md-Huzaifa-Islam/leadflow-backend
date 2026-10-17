import { fetchHomepageText, isPublicAddress } from './safe-fetch';

describe('SSRF guard', () => {
  it.each(['10.0.0.5', '127.0.0.1', '169.254.169.254', '172.20.1.1', '192.168.1.1', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1'])('blocks %s', (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });

  it.each(['8.8.8.8', '172.32.0.1', '2606:4700::1111'])('allows public %s', (ip) => {
    expect(isPublicAddress(ip)).toBe(true);
  });

  it('refuses hosts that resolve to private addresses and malformed domains', async () => {
    await expect(fetchHomepageText('localhost')).resolves.toBeNull();
    await expect(fetchHomepageText('127.0.0.1.nip.io')).resolves.toBeNull();
    await expect(fetchHomepageText('evil.com/../internal')).resolves.toBeNull();
  });
});
