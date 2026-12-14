jest.mock('../../src/lib/twofactor-gate', () => ({ completeSignIn: jest.fn(async (req, fields) => { Object.assign(req.session, fields); return { challenge: false }; }) }));
jest.mock('../../src/lib/whmcs', () => ({ call: jest.fn() }));
jest.mock('../../src/lib/catalog', () => ({ getTldPrices: jest.fn(), paymentMethods: jest.fn() }));
jest.mock('../../src/lib/currency', () => ({ accountCurrency: jest.fn(), format: n => `৳${n}` }));
jest.mock('../../src/lib/client', () => ({ invalidateClient: jest.fn() }));

const router = require('../../src/routes/store');
const whmcs = require('../../src/lib/whmcs');
const catalog = require('../../src/lib/catalog');
const currency = require('../../src/lib/currency');
const { safeNext } = require('../../src/lib/signin');
const route = (method) => router.stack.find(x => x.route?.path === '/domain-transfer' && x.route.methods[method]).route.stack.map(x => x.handle);
const [guard, get] = route('get');
const [, post] = route('post');
const response = () => ({ locals: { t: k => k }, status: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis(), render: jest.fn(), redirect: jest.fn() });
const account = { id: 1, code: 'BDT', prefix: '৳' };

beforeEach(() => {
  jest.clearAllMocks();
  currency.accountCurrency.mockResolvedValue(account);
  catalog.getTldPrices.mockResolvedValue({ com: { transfer: 1533 } });
  catalog.paymentMethods.mockResolvedValue([{ module: 'stripe', displayname: 'Card' }]);
});

test('login continues to the transfer URL with the domain, never an auth code', () => {
  const res = response();
  guard({ method: 'GET', query: { domain: 'example.com', eppcode: 'secret' }, session: {} }, res, jest.fn());
  const location = res.redirect.mock.calls[0][1];
  expect(location).not.toContain('secret');
  const next = new URL(location, 'https://app.test').searchParams.get('next');
  expect(safeNext(next)).toBe('/domain-transfer?domain=example.com');
  expect(safeNext('//evil.test')).toBe('/');
});

test('loads the account-currency price without creating an order', async () => {
  const req = { session: { clientId: 42 }, query: { domain: 'example.com' }, displayCurrency: account };
  const res = response();
  await get(req, res);
  expect(catalog.getTldPrices).toHaveBeenCalledWith(1);
  expect(res.render).toHaveBeenCalledWith('domain-transfer', expect.objectContaining({ domain: 'example.com', amount: 1533 }));
  expect(whmcs.call).not.toHaveBeenCalled();
});

test('submits only a domain transfer to WHMCS and continues to its invoice', async () => {
  const token = 'a'.repeat(64);
  const req = { sessionID: 'one', session: { clientId: 42, transferCsrf: token }, displayCurrency: account, body: { csrf: token, domain: 'example.com', eppcode: 'secret', paymentmethod: 'stripe', quotedAmount: '1533', quotedCurrency: 'BDT' } };
  const res = response();
  whmcs.call.mockResolvedValue({ result: 'success', orderid: 51, invoiceid: 901 });
  await post(req, res);
  expect(whmcs.call).toHaveBeenCalledWith('AddOrder', { clientid: 42, paymentmethod: 'stripe', 'domain[0]': 'example.com', 'domaintype[0]': 'transfer', 'regperiod[0]': '1', 'eppcode[0]': 'secret' });
  expect(res.redirect).toHaveBeenCalledWith(303, '/invoices/901/pay');
  expect(req.session.transferCsrf).toBeUndefined();
});

test('does not order on a stale quote or invalid request token', async () => {
  const token = 'b'.repeat(64);
  const req = { sessionID: 'two', session: { clientId: 42, transferCsrf: token }, displayCurrency: account, body: { csrf: token, domain: 'example.com', eppcode: 'secret', paymentmethod: 'stripe', quotedAmount: '1', quotedCurrency: 'BDT' } };
  const res = response();
  await post(req, res);
  expect(res.status).toHaveBeenCalledWith(422);
  expect(whmcs.call).not.toHaveBeenCalled();
  expect(res.render.mock.calls[0][1]).not.toHaveProperty('eppcode');
  req.body.csrf = 'bad';
  await post(req, response());
  expect(whmcs.call).not.toHaveBeenCalled();
});


test('real login route returns to the pre-filled domain transfer page', async () => {
  const express = require('express');
  const session = require('express-session');
  const auth = require('../../src/routes/auth');
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(session({ secret: 'test-only', resave: false, saveUninitialized: false }));
  app.use((req, res, next) => {
    req.displayCurrency = account;
    res.locals.t = k => k;
    res.render = (view, data) => res.json({ view, ...data });
    next();
  });
  app.use(auth);
  app.use(router);
  whmcs.call.mockImplementation(async (action) => {
    if (action === 'ValidateLogin') return { result: 'success', userid: 10 };
    if (action === 'GetUsers') return { result: 'success', users: [{ id: 10, email: 'test@example.com', clients: [{ id: 42, isOwner: true }] }] };
    throw new Error(`Unexpected action: ${action}`);
  });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const initial = await fetch(base + '/domain-transfer?domain=example.com', { redirect: 'manual' });
    const loginPath = initial.headers.get('location');
    expect(loginPath).toBe('/login?next=%2Fdomain-transfer%3Fdomain%3Dexample.com');
    const login = await fetch(base + loginPath);
    const loginView = await login.json();
    expect(loginView.next).toBe('/domain-transfer?domain=example.com');
    const posted = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email: 'test@example.com', password: 'test-password', next: loginView.next }) });
    expect(posted.status).toBe(303);
    expect(posted.headers.get('location')).toBe('/domain-transfer?domain=example.com');
    const cookie = posted.headers.get('set-cookie').split(';')[0];
    const transfer = await fetch(base + posted.headers.get('location'), { headers: { cookie } });
    expect(await transfer.json()).toMatchObject({ view: 'domain-transfer', domain: 'example.com', amount: 1533 });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
