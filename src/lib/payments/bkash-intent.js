'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const defaultFile = path.join(__dirname, '..', '..', '..', 'data', 'bkash.sqlite');
const dbFile = process.env.BKASH_INTENT_DB || defaultFile;
let db;

function database() {
  if (!db) {
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    db = new Database(dbFile);
    db.pragma('journal_mode = WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS bkash_payment_intents (
      payment_id TEXT PRIMARY KEY,
      invoice_id INTEGER NOT NULL,
      invoice_amount TEXT NOT NULL,
      invoice_currency TEXT NOT NULL,
      fx_rate TEXT NOT NULL,
      expected_bdt TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('created','processing','credited','review')),
      trx_id TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );`);
  }
  return db;
}

// Validate the durable intent store before contacting bKash. This prevents a
// gateway payment from being created when the local state file is unwritable.
function prepare() { database(); }

function create(intent) {
  database().prepare(`INSERT INTO bkash_payment_intents
    (payment_id, invoice_id, invoice_amount, invoice_currency, fx_rate, expected_bdt, state)
    VALUES (@paymentId, @invoiceId, @invoiceAmount, @invoiceCurrency, @fxRate, @expectedBdt, 'created')`).run({
    paymentId: String(intent.paymentId), invoiceId: Number(intent.invoiceId),
    invoiceAmount: Number(intent.invoiceAmount).toFixed(2), invoiceCurrency: String(intent.invoiceCurrency),
    fxRate: String(intent.fxRate), expectedBdt: Number(intent.expectedBdt).toFixed(2),
  });
}

function get(paymentId) { return database().prepare('SELECT * FROM bkash_payment_intents WHERE payment_id = ?').get(String(paymentId)); }

function claim(paymentId, trxId) {
  const d = database();
  return d.transaction(() => {
    const row = get(paymentId);
    if (!row || row.state !== 'created') return false;
    d.prepare("UPDATE bkash_payment_intents SET state='processing', trx_id=?, updated_at=CURRENT_TIMESTAMP WHERE payment_id=? AND state='created'")
      .run(String(trxId), String(paymentId));
    return true;
  })();
}

function setState(paymentId, state) {
  database().prepare('UPDATE bkash_payment_intents SET state=?, updated_at=CURRENT_TIMESTAMP WHERE payment_id=?').run(state, String(paymentId));
}

module.exports = { prepare, create, get, claim, setState };
