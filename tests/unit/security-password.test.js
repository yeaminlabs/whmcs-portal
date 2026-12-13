'use strict';

const express = require('express');
const session = require('express-session');
const http = require('http');

process.env.MOCK_MODE = 'true';

const portal = require('../../src/routes/portal');
const whmcs = require('../../src/lib/whmcs');

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(session({ secret: 'password-test-secret', resave: false, saveUninitialized: false }));
app.use((req, res, next) => {
  req.session.clientId = 1;
  req.session.clientEmail = 'demo@example.com';
  res.locals.t = (key) => key;
  res.render = (view, locals) => res.status(res.statusCode).json({ view, locals });
  next();
});
app.use('/', portal);

let server;
beforeAll((done) => { server = app.listen(0, done); });
afterAll((done) => { server.close(done); });

function postPassword(body) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port: server.address().port, path: '/security', method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve(JSON.parse(data)));
    });
    req.on('error', reject);
    req.end(new URLSearchParams(body).toString());
  });
}

describe('WHMCS account password change', () => {
  test('reproduces the old false-success: UpdateClient accepts password2 but leaves credentials unchanged', async () => {
    const attempted = 'IgnoredPassword2468';
    expect((await whmcs.call('UpdateClient', { clientid: 1, password2: attempted })).result).toBe('success');
    expect((await whmcs.call('ValidateLogin', { email: 'demo@example.com', password2: attempted })).result).toBe('error');
    expect((await whmcs.call('ValidateLogin', { email: 'demo@example.com', password2: 'demo1234' })).result).toBe('success');
  });

  test('the success response is followed by authentication with the new password only', async () => {
    const newPassword = 'NewlyChanged2468';
    const response = await postPassword({ currentpw: 'demo1234', newpw: newPassword, confirmpw: newPassword });

    expect(response.view).toBe('security');
    expect(response.locals.done).toBe(true);
    expect((await whmcs.call('ValidateLogin', { email: 'demo@example.com', password2: newPassword })).result).toBe('success');
    expect((await whmcs.call('ValidateLogin', { email: 'demo@example.com', password2: 'demo1234' })).result).toBe('error');
  });
});
