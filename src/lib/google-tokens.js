'use strict';

/**
 * Account-scoped OAuth connections, durable across sessions and server restarts.
 *
 * Encryption at rest (optional): when GOOGLE_TOKEN_KEY is set to a base64-encoded
 * 32-byte key, tokens are written with AES-256-GCM as "enc1:<base64(iv|tag|ciphertext)>".
 * Without the key, tokens are stored as before (plaintext JSON). Rows in either form are
 * readable under the matching key state, so enabling the key needs no data migration;
 * run scripts/encrypt-google-tokens.js to convert existing rows. There is no default key.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const LEGACY = process.env.GOOGLE_TOKENS_FILE || path.join(__dirname, '..', '..', 'data', 'google-tokens.json');
const FILE = process.env.GOOGLE_TOKENS_DB || LEGACY.replace(/\.json$/, '') + '.sqlite';
const PREFIX = 'enc1:';
const TOOLS = ['analytics', 'searchconsole'];

function loadKey() {
  const raw = (process.env.GOOGLE_TOKEN_KEY || '').trim();
  if (!raw) return null;
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error('GOOGLE_TOKEN_KEY must be a base64-encoded 32-byte key');
  return key;
}

const KEY = loadKey();

function encryptValue(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

function decryptValue(stored) {
  const buf = Buffer.from(stored.slice(PREFIX.length), 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}

/** Value to store for a serialized token. */
function toStored(json) {
  return KEY ? encryptValue(json) : json;
}

/** Parsed token from a stored value, or null when it cannot be read with the current key. */
function fromStored(stored, clientId, tool) {
  if (!stored.startsWith(PREFIX)) return JSON.parse(stored);
  if (!KEY) {
    console.error(`google-tokens: ${clientId}/${tool} is encrypted but GOOGLE_TOKEN_KEY is not set; treating as not connected`);
    return null;
  }
  try {
    return JSON.parse(decryptValue(stored));
  } catch {
    console.error(`google-tokens: ${clientId}/${tool} could not be decrypted with GOOGLE_TOKEN_KEY; treating as not connected`);
    return null;
  }
}

function withDatabase(fn) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 });
  const db = new Database(FILE, { timeout: 5000 });
  try {
    fs.chmodSync(FILE, 0o600);
    db.exec(`CREATE TABLE IF NOT EXISTS google_connections (
      client_id TEXT NOT NULL, tool TEXT NOT NULL, token TEXT NOT NULL,
      PRIMARY KEY (client_id, tool));
      CREATE TABLE IF NOT EXISTS google_migrations (name TEXT PRIMARY KEY);`);
    db.transaction(() => {
      if (db.prepare('SELECT name FROM google_migrations WHERE name = ?').get('json-v1')) return;
      if (fs.existsSync(LEGACY)) {
        const legacy = JSON.parse(fs.readFileSync(LEGACY, 'utf8'));
        const insert = db.prepare('INSERT OR IGNORE INTO google_connections VALUES (?, ?, ?)');
        for (const [clientId, tools] of Object.entries(legacy)) {
          for (const [tool, token] of Object.entries(tools || {})) {
            if (TOOLS.includes(tool) && token && typeof token === 'object') {
              insert.run(clientId, tool, toStored(JSON.stringify(token)));
            }
          }
        }
      }
      db.prepare('INSERT INTO google_migrations VALUES (?)').run('json-v1');
    })();
    return fn(db);
  } finally { db.close(); }
}

module.exports = {
  isEncryptionEnabled() {
    return Boolean(KEY);
  },
  get(clientId) {
    return withDatabase(db => {
      const rows = db.prepare('SELECT tool, token FROM google_connections WHERE client_id = ?').all(String(clientId));
      if (!rows.length) return null;
      const out = {};
      for (const r of rows) {
        const token = fromStored(r.token, clientId, r.tool);
        if (token) out[r.tool] = token;
      }
      return Object.keys(out).length ? out : null;
    });
  },
  set(clientId, tool, token) {
    if (!TOOLS.includes(tool)) throw new Error('Unknown Google tool');
    return withDatabase(db => db.transaction(() => {
      const old = db.prepare('SELECT token FROM google_connections WHERE client_id = ? AND tool = ?').get(String(clientId), tool);
      const previous = old ? (fromStored(old.token, clientId, tool) || {}) : {};
      const merged = { ...previous, ...token, refresh_token: token.refresh_token || previous.refresh_token };
      db.prepare('INSERT INTO google_connections VALUES (?, ?, ?) ON CONFLICT(client_id, tool) DO UPDATE SET token = excluded.token')
        .run(String(clientId), tool, toStored(JSON.stringify(merged)));
    })());
  },
  del(clientId, tool) {
    return withDatabase(db => db.prepare('DELETE FROM google_connections WHERE client_id = ? AND tool = ?').run(String(clientId), tool));
  },
  tools(clientId) {
    return withDatabase(db => db.prepare('SELECT tool FROM google_connections WHERE client_id = ? ORDER BY tool').all(String(clientId)).map(r => r.tool));
  },
  /**
   * Re-encrypt every plaintext row with the current key. Idempotent; returns the number converted.
   * Throws when no key is configured, so nothing is silently left in plaintext.
   */
  encryptExisting() {
    if (!KEY) throw new Error('GOOGLE_TOKEN_KEY is not set');
    return withDatabase(db => db.transaction(() => {
      const rows = db.prepare('SELECT client_id, tool, token FROM google_connections').all();
      const update = db.prepare('UPDATE google_connections SET token = ? WHERE client_id = ? AND tool = ?');
      let converted = 0;
      for (const r of rows) {
        if (r.token.startsWith(PREFIX)) continue;
        update.run(encryptValue(r.token), r.client_id, r.tool);
        converted += 1;
      }
      return converted;
    })());
  },
};
