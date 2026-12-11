'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const session = require('express-session');

const DEFAULT_FILE = process.env.SESSION_DB || path.join(__dirname, '..', '..', 'data', 'sessions.sqlite');
const PRUNE_INTERVAL_MS = 10 * 60 * 1000;

class SqliteStore extends session.Store {
  constructor(options = {}) {
    super();
    const file = options.file || DEFAULT_FILE;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this._db = new Database(file, { timeout: 5000 });
    try { fs.chmodSync(file, 0o600); } catch (_) { /* best effort */ }
    this._db.exec(`CREATE TABLE IF NOT EXISTS sessions (
      sid TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      expires INTEGER NOT NULL
    )`);
    this._prune = this._db.prepare('DELETE FROM sessions WHERE expires < ?');
    this._get = this._db.prepare('SELECT data FROM sessions WHERE sid = ? AND expires > ?');
    this._set = this._db.prepare('INSERT OR REPLACE INTO sessions (sid, data, expires) VALUES (?, ?, ?)');
    this._del = this._db.prepare('DELETE FROM sessions WHERE sid = ?');
    this._timer = setInterval(() => this._prune.run(Date.now()), PRUNE_INTERVAL_MS).unref();
  }

  get(sid, cb) {
    try {
      const row = this._get.get(sid, Date.now());
      cb(null, row ? JSON.parse(row.data) : null);
    } catch (e) { cb(e); }
  }

  set(sid, sess, cb) {
    try {
      const ttl = sess.cookie && sess.cookie.maxAge ? sess.cookie.maxAge * 1000 : 8 * 60 * 60 * 1000;
      this._set.run(sid, JSON.stringify(sess), Date.now() + ttl);
      cb(null);
    } catch (e) { cb(e); }
  }

  destroy(sid, cb) {
    try { this._del.run(sid); cb(null); } catch (e) { cb(e); }
  }

  touch(sid, sess, cb) { this.set(sid, sess, cb); }
}

module.exports = SqliteStore;
