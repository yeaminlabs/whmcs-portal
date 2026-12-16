const { DOMAIN_RE, normalizeDomain, tldOf } = require('../../src/lib/domain');
const { domainAvailability, lookupDomain } = require('../../src/lib/domain-availability');

describe('domain normalization and extension handling', () => {
  test.each([
    ['HTTPS://WWW.Example.COM/path.', 'example.com'],
    ['name.co.uk.', 'name.co.uk'],
    ['name.xn--p1ai', 'name.xn--p1ai'],
  ])('normalizes %s', (input, expected) => expect(normalizeDomain(input)).toBe(expected));

  test.each(['example.com', 'example.co.uk', 'name.xn--p1ai'])('accepts %s', (domain) => expect(DOMAIN_RE.test(domain)).toBe(true));
  test('rejects a one-character extension', () => expect(DOMAIN_RE.test('example.c')).toBe(false));
  test('keeps the complete multi-label extension for pricing', () => expect(tldOf('example.com.bd')).toBe('com.bd'));

  test('uses CheckDomain when DomainWhois rejects an extension', async () => {
    const whmcs = { call: jest.fn()
      .mockResolvedValueOnce({ result: 'error', message: 'registrar lookup failed' })
      .mockResolvedValueOnce({ result: 'success', available: true, sld: 'example', tld: 'com.bd' }) };
    const response = await lookupDomain(whmcs, 'example.com.bd');
    expect(response.result).toBe('success');
    expect(domainAvailability(response)).toBe(true);
    expect(whmcs.call).toHaveBeenNthCalledWith(2, 'CheckDomain', { sld: 'example', tld: 'com.bd' });
  });

  test('falls back to the WHMCS cart checker when WHOIS returns status=error', async () => {
    const whmcs = { call: jest.fn()
      .mockResolvedValueOnce({ result: 'success', status: 'error', whois: '' }) };
    const cartLookup = jest.fn().mockResolvedValue({ result: 'success', available: true, status: 'available' });
    const response = await lookupDomain(whmcs, 'telewindsadas.shop', { cartLookup });
    expect(response).toMatchObject({ result: 'success', available: true });
    expect(cartLookup).toHaveBeenCalledWith('telewindsadas.shop');
  });

  test('logs a cart failure with domain, stage, status and timing while preserving the inconclusive result', async () => {
    const whmcs = { call: jest.fn().mockResolvedValue({ result: 'success', status: 'error', whois: '' }) };
    const error = Object.assign(new Error('failure'), { stage: 'checkDomain', response: { status: 429 }, safeMessage: 'Cart lookup failed', safeResponse: 'Rate limited' });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const response = await lookupDomain(whmcs, 'sdfdsfsdfsdf.shop', { cartLookup: async () => { throw error; } });
      expect(domainAvailability(response)).toBeNull();
      expect(warn).toHaveBeenCalledWith('[domain-cart] lookup failed', expect.any(String));
      expect(JSON.parse(warn.mock.calls[0][1])).toMatchObject({ domain: 'sdfdsfsdfsdf.shop', tld: 'shop', stage: 'checkDomain', status: 429, response: 'Rate limited', elapsedMs: expect.any(Number) });
    } finally { warn.mockRestore(); }
  });
});
