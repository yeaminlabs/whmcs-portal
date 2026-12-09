jest.mock('../../src/lib/whmcs', () => ({ call: jest.fn() }));
jest.mock('../../src/lib/ownership', () => ({
  ownedService: jest.fn(), ownedInvoice: jest.fn(),
}));
jest.mock('../../src/lib/catalog', () => ({ paymentMethods: jest.fn() }));
jest.mock('../../src/lib/twofactor-store', () => ({}));

const whmcs = require('../../src/lib/whmcs');
const { ownedService, ownedInvoice } = require('../../src/lib/ownership');
const catalog = require('../../src/lib/catalog');
const router = require('../../src/routes/portal');
const renew = router.stack.find(layer => layer.route?.path === '/services/:id/renew' && layer.route.methods.post).route.stack[0].handle;

const service = { id: 61, pid: 70, clientid: 42, status: 'Active', billingcycle: 'Annually', paymentmethod: 'bkashcheckoutUrl' };
const response = () => ({
  locals: { t: key => key }, status: jest.fn().mockReturnThis(),
  render: jest.fn(), redirect: jest.fn(),
});

beforeEach(() => {
  jest.clearAllMocks();
  ownedService.mockResolvedValue(service);
  ownedInvoice.mockResolvedValue({
    invoiceid: 901, userid: 42, status: 'Unpaid',
    items: { item: [{ id: 2, type: 'Hosting', relid: 61 }] },
  });
  catalog.paymentMethods.mockResolvedValue([{ module: 'bkashcheckoutUrl' }]);
});

test('links the client to an existing unpaid invoice for this service without making an order', async () => {
  whmcs.call.mockImplementation(async (action) => {
    if (action === 'GetInvoices') return { result: 'success', totalresults: 1, invoices: { invoice: [{ id: 800 }] } };
    if (action === 'GetInvoice') return {
      result: 'success', invoiceid: 800, userid: 42, status: 'Unpaid',
      items: { item: [{ id: 1, type: 'Hosting', relid: 61 }] },
    };
    throw new Error(`Unexpected call ${action}`);
  });
  const res = response();
  await renew({ params: { id: '61' }, session: { clientId: 42 } }, res);
  expect(ownedService).toHaveBeenCalledWith(42, 61);
  expect(res.redirect).toHaveBeenCalledWith(303, '/invoices/800/pay');
  expect(whmcs.call).toHaveBeenCalledTimes(2);
  expect(whmcs.call).not.toHaveBeenCalledWith('AddOrder', expect.anything());
});

test('creates a WHMCS native on-demand renewal when no matching invoice exists', async () => {
  whmcs.call.mockImplementation(async (action, params) => {
    if (action === 'GetInvoices') return { result: 'success', totalresults: 0, invoices: { invoice: [] } };
    if (action === 'AddOrder') return { result: 'success', orderid: 51, invoiceid: 901 };
    if (action === 'AcceptOrder') return { result: 'success' };
    throw new Error(`Unexpected call ${action} ${JSON.stringify(params)}`);
  });
  const res = response();
  await renew({ params: { id: '61' }, session: { clientId: 42 } }, res);
  expect(whmcs.call).toHaveBeenCalledWith('AddOrder', {
    clientid: 42, paymentmethod: 'bkashcheckoutUrl', 'servicerenewals[0]': '61',
  });
  expect(whmcs.call).toHaveBeenCalledWith('AcceptOrder', {
    orderid: 51, autosetup: false, sendemail: false,
  }, { retries: 1 });
  expect(ownedInvoice).toHaveBeenCalledWith(42, 901);
  expect(res.redirect).toHaveBeenCalledWith(303, '/invoices/901/pay');
});

test('rejects a service status WHMCS does not allow for on-demand renewal', async () => {
  ownedService.mockResolvedValue({ ...service, status: 'Suspended' });
  const res = response();
  await renew({ params: { id: '61' }, session: { clientId: 42 } }, res);
  expect(res.status).toHaveBeenCalledWith(422);
  expect(whmcs.call).not.toHaveBeenCalled();
});

test('does not expose renewal for a service the logged-in client does not own', async () => {
  ownedService.mockResolvedValue(null);
  const res = response();
  await renew({ params: { id: '61' }, session: { clientId: 42 } }, res);
  expect(res.status).toHaveBeenCalledWith(404);
  expect(whmcs.call).not.toHaveBeenCalled();
});
const path = require('path');
const ejs = require('ejs');

test('service plan controls offer one-cycle manual renewal for active service types', async () => {
  const html = await ejs.renderFile(path.join(__dirname, '../../views/service/_plan.ejs'), {
    service, upgrades: [], t: (key, vars) => vars ? `${key}:${vars.cycle}` : key,
    st: value => value,
  });
  expect(html).toContain('action="/services/61/renew"');
  expect(html).toContain('svc.renewCta:Annually');
});
