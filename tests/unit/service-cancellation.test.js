const path = require('path');
const ejs = require('ejs');

jest.mock('../../src/lib/whmcs', () => ({ call: jest.fn() }));
jest.mock('../../src/lib/ownership', () => ({ ownedService: jest.fn() }));
jest.mock('../../src/lib/twofactor-store', () => ({}));
const whmcs = require('../../src/lib/whmcs');
const { ownedService } = require('../../src/lib/ownership');
const router = require('../../src/routes/portal');
const cancel = router.stack.find(layer => layer.route?.path === '/services/:id/cancel' && layer.route.methods.post).route.stack[0].handle;
const cancelPage = router.stack.find(layer => layer.route?.path === '/services/:id/cancel' && layer.route.methods.get).route.stack[0].handle;
const service = { id: 601, name: 'Test service', domain: 'test.example.com', status: 'Active' };

async function submit(body = {}) {
  const req = { params: { id: '601' }, session: { clientId: 42 }, body: {
    type: 'End of Billing Period', reasonCategory: 'not_needed',
    reasonDetails: 'I no longer need this service.', confirmName: service.domain, ...body,
  } };
  const res = { locals: { t: k => k }, status: jest.fn().mockReturnThis(), render: jest.fn(), redirect: jest.fn() };
  await cancel(req, res);
  return { req, res };
}

beforeEach(() => {
  jest.clearAllMocks();
  ownedService.mockResolvedValue(service);
  whmcs.call.mockResolvedValue({ result: 'success' });
});

test('end-of-period cancellation still submits directly to WHMCS', async () => {
  const { req, res } = await submit();
  expect(ownedService).toHaveBeenCalledWith(42, 601);
  expect(whmcs.call).toHaveBeenCalledTimes(1);
  expect(whmcs.call).toHaveBeenCalledWith('AddCancelRequest', {
    serviceid: 601, type: 'End of Billing Period', reason: '[not_needed] I no longer need this service.',
  });
  expect(req.session.flash.text).toBe('svc.cancelRequested');
  expect(res.redirect).toHaveBeenCalledWith('/services');
});

test.each(['Immediate', 'immediate', 'unknown'])('rejects unsupported cancellation type %s without any WHMCS mutation', async type => {
  const { res } = await submit({ type });
  expect(res.status).toHaveBeenCalledWith(422);
  expect(res.render).toHaveBeenCalledWith('error', expect.any(Object));
  expect(whmcs.call).not.toHaveBeenCalled();
});

test.each([{ reasonCategory: '' }, { reasonDetails: 'Too short' }, { confirmName: 'wrong' }])('retains required reason and name safeguards: %j', async body => {
  const { res } = await submit(body);
  expect(res.render).toHaveBeenCalledWith('error', expect.any(Object));
  expect(whmcs.call).not.toHaveBeenCalled();
});

test('GET /services/:id/cancel renders the separate cancellation page for an owned service', async () => {
  const req = { params: { id: '601' }, session: { clientId: 42 } };
  const res = { locals: { t: k => k, displayCurrency: { code: 'USD' } }, render: jest.fn() };
  await cancelPage(req, res);
  expect(ownedService).toHaveBeenCalledWith(42, 601);
  expect(res.render).toHaveBeenCalledWith('service-cancel', expect.objectContaining({ service }));
});

test('does not cancel a service the customer does not own', async () => {
  ownedService.mockResolvedValue(null);
  await submit();
  expect(whmcs.call).not.toHaveBeenCalled();
});

test.each(['service/_plan.ejs', 'service-detail.ejs'])('%s keeps cancellation off the service window, linking to the separate cancel page', async file => {
  const html = await ejs.renderFile(path.join(__dirname, '../../views', file), {
    service, upgrades: [{ pid: 2, name: 'Cheaper plan' }], t: k => k, st: s => s,
    money: String, price: String, fmtDate: String, billedAs: () => null, icon: () => '',
    accountCurrency: {}, displayCurrency: {}, ordered: null, error: null,
  }, { includer: () => ({ template: ' ' }) });
  expect(html).toContain(`href="/services/${service.id}/cancel"`);
  expect(html).not.toContain('name="reasonCategory"');
  expect(html).not.toContain('name="confirmName"');
  expect(html).not.toContain('svc.cancelIntro');
  expect(html).not.toMatch(/Immediate|immediateHint|svc\.immediate/);
});

test('service-cancel.ejs (the separate cancellation page) offers only end-of-period cancellation and retains safeguards', async () => {
  const html = await ejs.renderFile(path.join(__dirname, '../../views/service-cancel.ejs'), {
    service, upgrades: [{ pid: 2, name: 'Cheaper plan' }], t: k => k, st: s => s,
    money: String, price: String, fmtDate: String, billedAs: () => null, icon: () => '',
    accountCurrency: {}, displayCurrency: {}, ordered: null, error: null,
  }, { includer: () => ({ template: ' ' }) });
  expect(html).toContain('value="End of Billing Period"');
  expect(html).not.toMatch(/Immediate|immediateHint|svc\.immediate/);
  expect(html).toContain('svc.endOfPeriod');
  expect(html).toContain('name="reasonCategory" required');
  expect(html).toContain('minlength="20" required');
  expect(html).toContain('name="confirmName"');
  expect(html).toContain('svc.cancelAltDowngrade');
  expect(html).toContain('svc.cancelAltSupport');
  expect(html).toContain('svc.cancelLoses');
  expect(html).toContain('disabled');
});
