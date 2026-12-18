'use strict';

/**
 * WHMCS 8+ keeps credentials on User records, whose email can differ from the client's.
 * UpdateClient silently ignores password2, so changes go through the signed bridge.
 */
const whmcs = require('./whmcs');
const { bridge } = require('./bridge');

/** The login behind a client account: the given user, else the owner. */
async function loginUser(clientId, userId, fallbackEmail) {
  const data = await whmcs.call('GetClientsDetails', { clientid: Number(clientId) });
  const client = data.client || {};
  const raw = client.users?.user || [];
  const wanted = Number(userId || client.owner_user_id) || null;
  const found = (Array.isArray(raw) ? raw : [raw]).find((u) => Number(u.id) === wanted);
  return { userId: wanted, email: found?.email || fallbackEmail || client.email };
}

/** Sets the password and confirms WHMCS accepts it. Returns false when it did not take. */
async function setPassword(clientId, user, password) {
  const changed = await bridge('user.password.change', { clientId: Number(clientId), userId: user.userId, password });
  if (!changed || changed.updated !== true) return false;
  const verified = await whmcs.call('ValidateLogin', { email: user.email, password2: password });
  return verified.result === 'success' && Number(verified.userid) === user.userId;
}

module.exports = { loginUser, setPassword };
