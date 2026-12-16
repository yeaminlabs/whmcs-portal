CREATE TABLE IF NOT EXISTS bkash_payment_intents (
  payment_id TEXT PRIMARY KEY,
  invoice_id INTEGER NOT NULL,
  invoice_amount TEXT NOT NULL,
  invoice_currency TEXT NOT NULL,
  fx_rate TEXT NOT NULL,
  expected_bdt TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('created', 'processing', 'credited', 'review')),
  trx_id TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
