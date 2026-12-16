'use strict';

const stripe = require('../../src/lib/payments/stripe');

describe('Stripe charge eligibility', () => {
  test('accepts the minimum Stripe charge and larger amounts', () => {
    expect(stripe.isChargeableAmount(stripe.MINIMUM_AMOUNT_MINOR)).toBe(true);
    expect(stripe.isChargeableAmount(163)).toBe(true);
  });

  test('rejects zero, fractional and invalid amounts below the minimum', () => {
    expect(stripe.isChargeableAmount(49)).toBe(false);
    expect(stripe.isChargeableAmount(0)).toBe(false);
    expect(stripe.isChargeableAmount('not-a-number')).toBe(false);
  });
});
