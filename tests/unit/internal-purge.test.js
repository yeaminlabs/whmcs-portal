'use strict';

jest.mock('../../src/lib/google-connections', () => ({
  purgeClientConnections: jest.fn(),
}));

const { sign, verify, MAX_SKEW_SECONDS } = require('../../src/lib/internal-purge');

const SECRET = 'fixture-secret-value-0123456789';
// Same value as the PHP bridge test (whmcs-module/tests/run.php): proves both sides sign identically.
const PARITY_SIG = 'f8a16ea2240c4270dfdc17aba358e00cf5d3bb1d9752f83b04d7e637d43cc43a';
const NOW = 1797000000;

describe('signed purge request verification', () => {
  test('matches the PHP bridge signature for the same inputs', () => {
    expect(sign(42, NOW, SECRET)).toBe(PARITY_SIG);
  });

  test('accepts a fresh, correctly signed request', () => {
    expect(verify({ clientId: 42, ts: NOW, sig: PARITY_SIG, secret: SECRET, now: NOW })).toBe(true);
  });

  test('rejects a wrong secret, a tampered client id, and a bad signature format', () => {
    expect(verify({ clientId: 42, ts: NOW, sig: PARITY_SIG, secret: 'another-secret-value-0123456789', now: NOW })).toBe(false);
    expect(verify({ clientId: 43, ts: NOW, sig: PARITY_SIG, secret: SECRET, now: NOW })).toBe(false);
    expect(verify({ clientId: 42, ts: NOW, sig: 'abc', secret: SECRET, now: NOW })).toBe(false);
    expect(verify({ clientId: 42, ts: NOW, sig: undefined, secret: SECRET, now: NOW })).toBe(false);
  });

  test('rejects requests outside the clock-skew window in either direction', () => {
    const stale = NOW - MAX_SKEW_SECONDS - 1;
    const future = NOW + MAX_SKEW_SECONDS + 1;
    expect(verify({ clientId: 42, ts: stale, sig: sign(42, stale, SECRET), secret: SECRET, now: NOW })).toBe(false);
    expect(verify({ clientId: 42, ts: future, sig: sign(42, future, SECRET), secret: SECRET, now: NOW })).toBe(false);
  });

  test('fails closed with no secret, and rejects zero or malformed client ids', () => {
    expect(verify({ clientId: 42, ts: NOW, sig: PARITY_SIG, secret: '', now: NOW })).toBe(false);
    expect(verify({ clientId: 0, ts: NOW, sig: sign(0, NOW, SECRET), secret: SECRET, now: NOW })).toBe(false);
    expect(verify({ clientId: '4x', ts: NOW, sig: PARITY_SIG, secret: SECRET, now: NOW })).toBe(false);
  });
});

describe('POST /internal/google/purge', () => {
  const { purgeClientConnections } = require('../../src/lib/google-connections');
  const config = require('../../src/config');
  const router = require('../../src/routes/internal-google');

  function handler() {
    for (const layer of router.stack) {
      if (layer.route && layer.route.path === '/internal/google/purge' && layer.route.methods.post) {
        const stack = layer.route.stack;
        return stack[stack.length - 1].handle;
      }
    }
    throw new Error('route not found');
  }
  function res() {
    const r = {};
    r.status = jest.fn(() => r);
    r.json = jest.fn(() => r);
    return r;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    purgeClientConnections.mockResolvedValue(['analytics', 'searchconsole']);
  });

  test('fails closed (503) when no bridge secret is configured', async () => {
    const saved = config.bridge.secret;
    config.bridge.secret = '';
    const r = res();
    await handler()({ body: { clientId: 42, ts: NOW, sig: PARITY_SIG } }, r);
    config.bridge.secret = saved;
    expect(r.status).toHaveBeenCalledWith(503);
    expect(purgeClientConnections).not.toHaveBeenCalled();
  });

  test('rejects an unsigned or wrongly signed request (403) and purges nothing', async () => {
    const saved = config.bridge.secret;
    config.bridge.secret = SECRET;
    const r = res();
    await handler()({ body: { clientId: 42, ts: Math.floor(Date.now() / 1000), sig: 'a'.repeat(64) } }, r);
    config.bridge.secret = saved;
    expect(r.status).toHaveBeenCalledWith(403);
    expect(purgeClientConnections).not.toHaveBeenCalled();
  });

  test('a valid signed request purges that client and reports the count', async () => {
    const saved = config.bridge.secret;
    config.bridge.secret = SECRET;
    const ts = Math.floor(Date.now() / 1000);
    const r = res();
    await handler()({ body: { clientId: 42, ts, sig: sign(42, ts, SECRET) } }, r);
    config.bridge.secret = saved;
    expect(purgeClientConnections).toHaveBeenCalledWith('42');
    expect(r.json).toHaveBeenCalledWith({ ok: true, removed: 2 });
  });
});
