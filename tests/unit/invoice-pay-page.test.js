'use strict';

jest.mock('../../src/lib/ownership', () => ({
  ownedInvoice: jest.fn(),
  ownedService: jest.fn(),
  ownedDomain: jest.fn(),
  ownedQuote: jest.fn(),
  ownedTicket: jest.fn(),
}));
jest.mock('../../src/lib/client', () => ({
  getClient: jest.fn(),
  invalidateClient: jest.fn(),
}));

const config = require('../../src/config');
const catalog = require('../../src/lib/catalog');
const { ownedInvoice } = require('../../src/lib/ownership');
const { getClient } = require('../../src/lib/client');
const whmcs = require('../../src/lib/whmcs');
const currency = require('../../src/lib/currency');
const pay = require('../../src/routes/pay');
const portal = require('../../src/routes/portal');

const payPage = portal.stack
  .find(layer => layer.route?.path === '/invoices/:id/pay' && layer.route.methods.get)
  .route.stack.at(-1).handle;

describe('invoice payment page', () => {
  const originalStripeEnabled = config.stripe.enabled;
  let amountSpy;
  let methodsSpy;
  let currencySpy;
  let whmcsSpy;

  beforeEach(() => {
    config.stripe.enabled = true;
    ownedInvoice.mockResolvedValue({
      invoiceid: 5058, userid: 42, status: 'Unpaid', balance: '1.63', currencycode: 'BDT',
    });
    getClient.mockResolvedValue({ client: { credit: '0.00' } });
    methodsSpy = jest.spyOn(catalog, 'paymentMethods').mockResolvedValue([{ module: 'stripe' }]);
    amountSpy = jest.spyOn(pay, 'stripeAmount').mockResolvedValue({
      amount: 1.63, charge: 0.01, minor: 1, currency: { code: 'USD' },
    });
  });

  afterEach(() => {
    amountSpy.mockRestore();
    methodsSpy.mockRestore();
    currencySpy?.mockRestore();
    whmcsSpy?.mockRestore();
    config.stripe.enabled = originalStripeEnabled;
    jest.clearAllMocks();
  });

  test('invoice 5059 resolves omitted invoice currency from WHMCS client USD and charges $5.26', async () => {
    ownedInvoice.mockResolvedValue({ invoiceid: 5059, userid: 2767, status: 'Unpaid', balance: '5.26' });
    amountSpy.mockRestore();
    currencySpy = jest.spyOn(currency, 'listCurrencies').mockResolvedValue([
      { id: 1, code: 'BDT', prefix: '৳', rate: 1, format: 2 },
      { id: 2, code: 'USD', prefix: '$', rate: 0.00813, format: 2 },
    ]);
    whmcsSpy = jest.spyOn(whmcs, 'call').mockResolvedValue({ result: 'success', client: { currency: '2' } });
    const result = await pay.stripeAmount(await ownedInvoice());
    expect(whmcsSpy).toHaveBeenCalledWith('GetClientsDetails', { clientid: 2767, stats: true });
    expect(result).toMatchObject({ amount: 5.26, charge: 5.26, minor: 526, currency: { code: 'USD' } });
  });

  test('currency ambiguity fails closed instead of converting invoice balance as BDT', async () => {
    ownedInvoice.mockResolvedValue({ invoiceid: 5059, userid: 2767, status: 'Unpaid', balance: '5.26' });
    amountSpy.mockRestore();
    currencySpy = jest.spyOn(currency, 'listCurrencies').mockResolvedValue([
      { id: 1, code: 'BDT', prefix: '৳', rate: 1, format: 2 },
      { id: 2, code: 'USD', prefix: '$', rate: 0.00813, format: 2 },
    ]);
    whmcsSpy = jest.spyOn(whmcs, 'call').mockResolvedValue({ result: 'success', client: { currency: '99' } });
    await expect(pay.stripeAmount(await ownedInvoice())).rejects.toThrow('Invoice currency could not be determined safely');
  });

  test.each([
    ['normal client session', { clientId: 42 }],
    ['admin impersonation session', { clientId: 42, impersonating: true, impersonatingName: 'SNBD QA Isolation' }],
  ])('%s renders the enabled Stripe method for a low-amount invoice', async (_label, session) => {
    const req = { params: { id: '5058' }, session, query: {} };
    const res = {
      locals: { t: key => key },
      status: jest.fn().mockReturnThis(),
      render: jest.fn(),
    };

    await expect(payPage(req, res)).resolves.toBeUndefined();
    expect(res.render).toHaveBeenCalledWith('invoice-pay', expect.objectContaining({
      paymethods: [{ module: 'stripe' }],
      inApp: ['stripe'],
    }));
    expect(res.status).toHaveBeenCalledWith(200);
  });
});
