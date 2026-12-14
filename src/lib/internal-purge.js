'use strict';

/**
 * Signed request for "delete this client's Google tokens now", sent by the WHMCS
 * bridge when a client is closed or deleted. Signature = HMAC-SHA256 over a fixed
 * label, the client id and a unix timestamp, keyed with BRIDGE_SECRET. The timestamp
 * limits replay to a short window; purging is idempotent, so a replay is harmless.
 */

const crypto = require('crypto');

const LABEL = 'google-purge';
const MAX_SKEW_SECONDS = 300;

function message(clientId, ts) {
  return [LABEL, String(clientId), String(ts)].join('\n');
}

function sign(clientId, ts, secret) {
  return crypto.createHmac('sha256', secret).update(message(clientId, ts)).digest('hex');
}

function verify({ clientId, ts, sig, secret, now = Math.floor(Date.now() / 1000) }) {
  if (!secret) return false;
  if (!/^[1-9]\d*$/.test(String(clientId))) return false;
  if (!/^\d+$/.test(String(ts))) return false;
  if (Math.abs(now - Number(ts)) > MAX_SKEW_SECONDS) return false;
  if (!/^[a-f0-9]{64}$/i.test(String(sig || ''))) return false;
  const expected = Buffer.from(sign(clientId, ts, secret), 'hex');
  const given = Buffer.from(String(sig), 'hex');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

module.exports = { sign, verify, MAX_SKEW_SECONDS };
