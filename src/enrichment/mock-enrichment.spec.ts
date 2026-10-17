import { mockEnrich } from './mock-enrichment';

describe('mockEnrich', () => {
  it('returns directory data for known domains', () => {
    expect(mockEnrich('sara@helixhealth.de')).toMatchObject({ companyName: 'Helix Health', industry: 'Healthcare', country: 'DE', sizeBand: '1000+' });
  });

  it('derives country, industry and a stable size for unknown domains', () => {
    const a = mockEnrich('x@fast-freight.co.uk');
    expect(a).toMatchObject({ companyName: 'Fast Freight', country: 'GB', industry: 'Logistics' });
    expect(mockEnrich('y@fast-freight.co.uk').sizeBand).toBe(a.sizeBand);
  });

  it('returns nothing for personal mailboxes', () => {
    expect(mockEnrich('someone@gmail.com')).toEqual({ companyName: null, domain: null, industry: null, sizeBand: null, country: null, websiteTitle: null });
  });
});
