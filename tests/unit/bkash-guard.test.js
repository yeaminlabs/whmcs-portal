'use strict';

const guard = require('../../src/lib/payments/bkash-guard');
const path = require('path');

describe('bKash guarded amounts', () => {
  test('converts USD and preserves fee plus ceiling', () => expect(guard.expectedBdt(3.25, 1.85, 36.923)).toBe(123));
  test('supports native BDT', () => expect(guard.expectedBdt(4, 1.85, 1)).toBe(5));
  test('rejects missing or invalid FX', () => {
    expect(() => guard.expectedBdt(3.25, 1.85, null)).toThrow(/conversion/);
    expect(() => guard.expectedBdt(3.25, 1.85, 0)).toThrow(/conversion/);
  });
  const intent = { invoice_id: 12, invoice_amount: '3.25', invoice_currency: 'USD', payment_id: 'p1', expected_bdt: '123.00' };
  const invoice = { invoiceid: 12, balance: '3.25', currencycode: 'USD' };
  test('accepts exact server-to-server confirmation', () => expect(() => guard.verify(intent, invoice, { paymentID: 'p1', currency: 'BDT', amount: '123.00' })).not.toThrow());
  test.each([
    ['amount', { amount: '124.00' }], ['currency', { currency: 'USD' }], ['payment id', { paymentID: 'p2' }],
  ])('rejects mismatched %s', (_, change) => expect(() => guard.verify(intent, invoice, { paymentID: 'p1', currency: 'BDT', amount: '123.00', ...change })).toThrow(/mismatch/));
  test('rejects changed invoice balance before credit', () => expect(() => guard.verify(intent, { ...invoice, balance: '4.25' }, { paymentID: 'p1', currency: 'BDT', amount: '123.00' })).toThrow(/changed/));
  test('accepts when invoice currencycode is empty (resolved via fallback at payment creation)', () => {
    // invoice.currencycode can be blank when WHMCS omits it; guard must not throw
    expect(() => guard.verify(intent, { ...invoice, currencycode: '' }, { paymentID: 'p1', currency: 'BDT', amount: '123.00' })).not.toThrow();
  });
  test('accepts when invoice currencycode is null', () => {
    expect(() => guard.verify(intent, { ...invoice, currencycode: null }, { paymentID: 'p1', currency: 'BDT', amount: '123.00' })).not.toThrow();
  });
  test('logs a warning (not a throw) when stored and current currency differ but both are set', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => guard.verify({ ...intent, invoice_currency: 'USD' }, { ...invoice, currencycode: 'BDT' }, { paymentID: 'p1', currency: 'BDT', amount: '123.00' })).not.toThrow();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('currency mismatch'));
    warnSpy.mockRestore();
  });
  test('still throws on actual BDT amount mismatch regardless of currency', () => {
    expect(() => guard.verify(intent, { ...invoice, currencycode: '' }, { paymentID: 'p1', currency: 'BDT', amount: '999.00' })).toThrow(/mismatch/);
  });
  test('claims an intent once so duplicate callbacks cannot credit twice', () => {
    const file = path.join('/tmp', `bkash-test-${process.pid}.sqlite`);
    process.env.BKASH_INTENT_DB = file;
    jest.resetModules();
    const intents = require('../../src/lib/payments/bkash-intent');
    intents.create({ paymentId: `p-${process.pid}`, invoiceId: 12, invoiceAmount: 3.25, invoiceCurrency: 'USD', fxRate: 36.923, expectedBdt: 123 });
    expect(intents.claim(`p-${process.pid}`, 'trx-1')).toBe(true);
    expect(intents.claim(`p-${process.pid}`, 'trx-1')).toBe(false);
  });

  test('prepares the intent store before a gateway request', () => {
    const file = path.join('/tmp', `bkash-prepare-${process.pid}.sqlite`);
    process.env.BKASH_INTENT_DB = file;
    jest.resetModules();
    const intents = require('../../src/lib/payments/bkash-intent');
    expect(() => intents.prepare()).not.toThrow();
  });
});
