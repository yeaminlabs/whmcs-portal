'use strict';

const express = require('express');
const http = require('http');

process.env.MOCK_MODE = 'true';

jest.mock('../../src/lib/bridge', () => ({ bridge: jest.fn(), bridgeError: jest.fn(), READ_OPS: new Set() }));
jest.mock('../../src/lib/reset-tokens', () => ({ valid: jest.fn(), consume: jest.fn(), create: jest.fn() }));

const { bridge } = require('../../src/lib/bridge');
const resetTokens = require('../../src/lib/reset-tokens');
const whmcs = require('../../src/lib/whmcs');
const policy = require('../../src/lib/password-policy');
const auth = require('../../src/routes/auth');
const portal = require('../../src/routes/portal');
const twofactor = require('../../src/routes/twofactor');

const lastHandler = (router, path) => router.stack
  .find((l) => l.route?.path === path && l.route.methods.post).route.stack.at(-1).handle;

function response() {
  const res = { locals: { t: (k) => k }, render: jest.fn(), redirect: jest.fn() };
  res.status = jest.fn(() => res);
  return res;
}

// The login email differs from the client's contact email, as after a profile email edit.
const client = { email: 'billing@example.com', owner_user_id: 9, users: { user: [{ id: 9, email: 'login@example.com' }] } };

describe('account passwords go to the WHMCS user', () => {
  let call;
  beforeEach(() => {
    jest.clearAllMocks();
    bridge.mockResolvedValue({ updated: true });
    call = jest.spyOn(whmcs, 'call').mockImplementation(async (action) => (
      action === 'GetClientsDetails' ? { result: 'success', client } : { result: 'success', userid: 9 }));
  });
  afterEach(() => call.mockRestore());

  const change = async (newpw) => {
    const res = response();
    await lastHandler(portal, '/security')({
      body: { currentpw: 'OldPassword123', newpw, confirmpw: newpw },
      session: { clientId: 4, clientEmail: 'billing@example.com' },
    }, res);
    return res.render.mock.calls[0][1];
  };

  test('change uses the login email and the bridge', async () => {
    expect((await change('BrandNewPass42')).done).toBe(true);
    expect(call).toHaveBeenCalledWith('ValidateLogin', { email: 'login@example.com', password2: 'OldPassword123' });
    expect(bridge).toHaveBeenCalledWith('user.password.change', { clientId: 4, userId: 9, password: 'BrandNewPass42' });
  });

  test.each(['Short1Aa', 'abcdefghijk1'])('rejects %s, which WHMCS policy refuses', async (pw) => {
    expect((await change(pw)).error).toBe('sec.rule');
    expect(bridge).not.toHaveBeenCalled();
  });

  test('reset changes the user password, never UpdateClient password2', async () => {
    resetTokens.valid.mockReturnValue({ clientId: 4, email: 'billing@example.com' });
    const res = response();
    await lastHandler(auth, '/reset-password')({ body: { token: 't', newpw: 'BrandNewPass42', confirmpw: 'BrandNewPass42' } }, res);
    expect(bridge).toHaveBeenCalledWith('user.password.change', { clientId: 4, userId: 9, password: 'BrandNewPass42' });
    expect(call.mock.calls.map(([a]) => a)).not.toContain('UpdateClient');
    expect(res.redirect).toHaveBeenCalledWith(303, '/login?reset=1');
  });

  test('reset keeps the link usable when WHMCS does not take the password', async () => {
    resetTokens.valid.mockReturnValue({ clientId: 4, email: 'billing@example.com' });
    bridge.mockResolvedValue({ updated: false });
    const res = response();
    await lastHandler(auth, '/reset-password')({ body: { token: 't', newpw: 'BrandNewPass42', confirmpw: 'BrandNewPass42' } }, res);
    expect(resetTokens.consume).not.toHaveBeenCalled();
    expect(res.redirect).not.toHaveBeenCalled();
  });

  test('strength scoring matches WHMCS', () => {
    expect(policy.strength('abcdefghijk1')).toBe(40);
    expect(policy.strength('abcdefghij12')).toBe(50);
  });
});

describe('two-factor while impersonating', () => {
  const app = express();
  app.use((req, res, next) => { req.session = { clientId: 4, impersonating: true }; next(); });
  app.use(twofactor);
  let server;
  beforeAll((done) => { server = app.listen(0, done); });
  afterAll((done) => { server.close(done); });

  const post = (path) => new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port: server.address().port, path, method: 'POST' }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject).end();
  });

  test.each([['/api/2fa/setup', 403], ['/api/2fa/setup/confirm', 302], ['/security/2fa/setup', 302]])('blocks %s', async (path, status) => {
    expect(await post(path)).toBe(status);
  });
});
