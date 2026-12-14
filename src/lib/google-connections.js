'use strict';

/**
 * Shared lifecycle for a client's Google connections: revoke the grant at Google,
 * delete the stored tokens, and drop cached Search Console responses.
 *
 * Both Google tools share one OAuth grant per client, so a single revoke covers
 * every stored token for that client. Revocation is best effort: a failure must not
 * stop local deletion.
 */

const axios = require('axios');
const gtokens = require('./google-tokens');
const { invalidate } = require('./cache');

/** Ask Google to revoke the grant behind this token. Returns true when Google accepted it. */
async function revokeAtGoogle(token) {
  const value = token && (token.refresh_token || token.access_token);
  if (!value) return false;
  try {
    await axios.post('https://oauth2.googleapis.com/revoke', new URLSearchParams({ token: value }).toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    return true;
  } catch {
    return false;
  }
}

function clearCachedData(clientId) {
  invalidate(`sc:sites:${clientId}`);
  invalidate(`sc:data:${clientId}:*`);
}

/**
 * Remove every Google connection for a client: revoke the shared grant once, delete
 * all stored tokens, and clear that client's cached data. Returns the tools removed.
 * Intended to be called when the portal account is closed; see the missing integration
 * note in the security report. Not wired to any route or WHMCS hook yet.
 */
async function purgeClientConnections(clientId) {
  const id = String(clientId);
  const stored = gtokens.get(id);
  const tools = gtokens.tools(id);
  if (stored) {
    // Any stored token identifies the grant; prefer a refresh token so the grant itself is revoked.
    const sample = Object.values(stored).find((t) => t && t.refresh_token) || Object.values(stored)[0];
    await revokeAtGoogle(sample);
  }
  for (const tool of tools) gtokens.del(id, tool);
  clearCachedData(id);
  return tools;
}

module.exports = { revokeAtGoogle, clearCachedData, purgeClientConnections };
