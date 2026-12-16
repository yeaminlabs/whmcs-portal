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
const pay = require('../../src/routes/pay');
const portal = require('../../src/routes/portal');

const payPage = portal.stack
  .find(layer => layer.route?.path === '/invoices/:id/pay' && layer.route.methods.get)
  .route.stack.at(-1).handle;

describe('invoice payment page', () => {
  const originalStripeEnabled = config.stripe.enabled;
  let amountSpy;
  let methodsSpy;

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
    config.stripe.enabled = originalStripeEnabled;
    jest.clearAllMocks();
  });

  test('low-amount invoice renders normally and keeps Stripe selectable', async () => {
    const req = { params: { id: '5058' }, session: { clientId: 42 }, query: {} };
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
