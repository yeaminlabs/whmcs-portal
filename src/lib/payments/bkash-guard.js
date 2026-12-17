'use strict';

function expectedBdt(amount, feePercent, rate) {
  const n = Number(amount); const r = Number(rate);
  if (!Number.isFinite(n) || n < 0 || !Number.isFinite(r) || r <= 0) throw new Error('Currency conversion is temporarily unavailable. Please retry or choose another payment method.');
  const fee = Number(feePercent) > 0 ? (Number(feePercent) / 100) * n : 0;
  return Math.ceil((n + fee) * r);
}

function verify(intent, invoice, gateway) {
  if (!intent || String(intent.invoice_id) !== String(invoice.invoiceid)) throw new Error('Payment intent does not match this invoice.');
  if (Number(intent.invoice_amount).toFixed(2) !== Number(invoice.balance).toFixed(2)) throw new Error('Invoice balance changed; payment requires manual review.');
  // invoice.currencycode can be empty when the currency was resolved via prefix/client fallback at
  // payment-creation time; the BDT amount check below is the real fraud guard, so only warn here.
  if (invoice.currencycode && String(intent.invoice_currency).toUpperCase() !== String(invoice.currencycode).toUpperCase()) {
    console.warn(`[bkash-guard] currency mismatch on invoice ${invoice.invoiceid}: stored=${intent.invoice_currency} whmcs=${invoice.currencycode}`);
  }
  if (String(intent.payment_id) !== String(gateway.paymentID)) throw new Error('Payment ID mismatch; payment requires manual review.');
  if (String(gateway.currency).toUpperCase() !== 'BDT' || Number(gateway.amount).toFixed(2) !== Number(intent.expected_bdt).toFixed(2)) throw new Error('Gateway amount or currency mismatch; payment requires manual review.');
}

module.exports = { expectedBdt, verify };
