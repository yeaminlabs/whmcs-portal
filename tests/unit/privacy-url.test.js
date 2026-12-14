'use strict';

/**
 * Regression: privacyUrl must never be derived from the internal WHMCS_URL
 * (which is typically http://127.0.0.1:PORT for loopback API access).
 * It must use WHMCS_PUBLIC_URL or PRIVACY_URL instead.
 */

function simulateServerFallback(config) {
  const pubWhmcs = config.whmcsPublicUrl || config.whmcsStoreUrl;
  return config.privacyUrl || (pubWhmcs ? pubWhmcs + '/privacypolicy.php' : '/store');
}

describe('privacyUrl derivation — no internal URL leaks', () => {
  const SAVED = {};

  beforeEach(() => {
    ['WHMCS_URL', 'WHMCS_PUBLIC_URL', 'WHMCS_STORE_URL', 'PRIVACY_URL'].forEach((k) => {
      SAVED[k] = process.env[k];
    });
    jest.resetModules();
  });

  afterEach(() => {
    ['WHMCS_URL', 'WHMCS_PUBLIC_URL', 'WHMCS_STORE_URL', 'PRIVACY_URL'].forEach((k) => {
      if (SAVED[k] === undefined) delete process.env[k];
      else process.env[k] = SAVED[k];
    });
    jest.resetModules();
  });

  test('PRIVACY_URL is used directly when set', () => {
    process.env.PRIVACY_URL = 'https://snbdhost.com/privacy-policy';
    process.env.WHMCS_URL = 'http://127.0.0.1:8081';
    const config = require('../../src/config');
    expect(config.privacyUrl).toBe('https://snbdhost.com/privacy-policy');
    expect(simulateServerFallback(config)).toBe('https://snbdhost.com/privacy-policy');
    expect(simulateServerFallback(config)).not.toContain('127.0.0.1');
  });

  test('WHMCS_PUBLIC_URL is used in fallback instead of internal WHMCS_URL', () => {
    process.env.WHMCS_URL = 'http://127.0.0.1:8081';
    process.env.WHMCS_PUBLIC_URL = 'https://portal.snbdhost.com';
    delete process.env.PRIVACY_URL;
    delete process.env.WHMCS_STORE_URL;
    const config = require('../../src/config');
    expect(config.whmcsPublicUrl).toBe('https://portal.snbdhost.com');
    const derived = simulateServerFallback(config);
    expect(derived).toBe('https://portal.snbdhost.com/privacypolicy.php');
    expect(derived).not.toContain('127.0.0.1');
  });

  test('internal loopback WHMCS_URL never appears in derived privacyUrl', () => {
    process.env.WHMCS_URL = 'http://127.0.0.1:8081';
    delete process.env.PRIVACY_URL;
    delete process.env.WHMCS_PUBLIC_URL;
    delete process.env.WHMCS_STORE_URL;
    const config = require('../../src/config');
    const derived = simulateServerFallback(config);
    expect(derived).not.toContain('127.0.0.1');
  });
});
