'use strict';

/** Account-scoped OAuth connections, durable across sessions and server restarts. */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const config = require('../config');

const LEGACY = process.env.GOOGLE_TOKENS_FILE || path.join(__dirname, '..', '..', 'data', 'google-tokens.json');
const FILE = process.env.GOOGLE_TOKENS_DB || LEGACY.replace(/\.json$/, '') + '.sqlite';

function encKey() {
  const raw = process.env.GOOGLE_TOKENS_KEY || config.sessionSecret;
  return crypto.createHash('sha256').update('portal-gtokens:' + raw).digest();
}

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
}

function decrypt(blob) {
  const [iv, tag, data] = blob.split('.').map((s) => Buffer.from(s, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', encKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

function isEncrypted(blob) {
  return typeof blob === 'string' && blob.split('.').length === 3 && !blob.startsWith('{');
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
      if (!db.prepare('SELECT name FROM google_migrations WHERE name = ?').get('json-v1')) {
        if (fs.existsSync(LEGACY)) {
          const legacy = JSON.parse(fs.readFileSync(LEGACY, 'utf8'));
          const insert = db.prepare('INSERT OR IGNORE INTO google_connections VALUES (?, ?, ?)');
          for (const [clientId, tools] of Object.entries(legacy)) {
            for (const [tool, token] of Object.entries(tools || {})) {
              if (['analytics', 'searchconsole'].includes(tool) && token && typeof token === 'object') {
                insert.run(clientId, tool, encrypt(JSON.stringify(token)));
              }
            }
          }
        }
        db.prepare('INSERT INTO google_migrations VALUES (?)').run('json-v1');
      }
      if (!db.prepare('SELECT name FROM google_migrations WHERE name = ?').get('encrypt-v1')) {
        const rows = db.prepare('SELECT client_id, tool, token FROM google_connections').all();
        const upd = db.prepare('UPDATE google_connections SET token = ? WHERE client_id = ? AND tool = ?');
        for (const row of rows) {
          if (!isEncrypted(row.token)) {
            upd.run(encrypt(row.token), row.client_id, row.tool);
          }
        }
        db.prepare('INSERT INTO google_migrations VALUES (?)').run('encrypt-v1');
      }
    })();
    return fn(db);
  } finally { db.close(); }
}

module.exports = {
  get(clientId) {
    return withDatabase(db => {
      const rows = db.prepare('SELECT tool, token FROM google_connections WHERE client_id = ?').all(String(clientId));
      return rows.length ? Object.fromEntries(rows.map(r => [r.tool, JSON.parse(decrypt(r.token))])) : null;
    });
  },
  set(clientId, tool, token) {
    if (!['analytics', 'searchconsole'].includes(tool)) throw new Error('Unknown Google tool');
    return withDatabase(db => db.transaction(() => {
      const old = db.prepare('SELECT token FROM google_connections WHERE client_id = ? AND tool = ?').get(String(clientId), tool);
      const previous = old ? JSON.parse(decrypt(old.token)) : {};
      const merged = { ...previous, ...token, refresh_token: token.refresh_token || previous.refresh_token };
      db.prepare('INSERT INTO google_connections VALUES (?, ?, ?) ON CONFLICT(client_id, tool) DO UPDATE SET token = excluded.token')
        .run(String(clientId), tool, encrypt(JSON.stringify(merged)));
    })());
  },
  del(clientId, tool) {
    return withDatabase(db => db.prepare('DELETE FROM google_connections WHERE client_id = ? AND tool = ?').run(String(clientId), tool));
  },
  tools(clientId) {
    return withDatabase(db => db.prepare('SELECT tool FROM google_connections WHERE client_id = ? ORDER BY tool').all(String(clientId)).map(r => r.tool));
  },
};
