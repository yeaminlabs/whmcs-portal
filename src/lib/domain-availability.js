'use strict';

const axios = require('axios');
const config = require('../config');

/** Normalize the several availability shapes returned by WHMCS integrations. */
function domainAvailability(response) {
  const root = response && typeof response === 'object' ? response : {};
  const data = root.data && typeof root.data === 'object' ? root.data : root;
  const status = String(data.status || root.status || '').trim().toLowerCase();
  if (status === 'available') return true;
  if (['unavailable', 'registered', 'reserved', 'taken'].includes(status)) return false;
  for (const key of ['available', 'is_available', 'is_domain_available']) {
    if (typeof data[key] === 'boolean') return data[key];
    if (typeof root[key] === 'boolean') return root[key];
  }
  return null;
}

/**
 * DomainWhois is the normal WHMCS action. Some installations expose the
 * legacy CheckDomain action as a second API path, so try it for hard API
 * errors before using the cart checker below.
 */
async function lookupDomain(whmcs, domain, { cartLookup = cartDomainLookup } = {}) {
  const primary = await whmcs.call('DomainWhois', { domain });
  if (primary && primary.result === 'success' && domainAvailability(primary) !== null) return primary;
  const labels = String(domain).split('.');
  const sld = labels.shift();
  const tld = labels.join('.');
  if (primary && primary.result !== 'success' && sld && tld) {
    const fallback = await whmcs.call('CheckDomain', { sld, tld });
    if (fallback && fallback.result === 'success' && domainAvailability(fallback) !== null) return fallback;
  }
  const started = Date.now();
  const cart = await cartLookup(domain).catch((err) => {
    console.warn('[domain-cart] lookup failed', JSON.stringify({ domain, tld, elapsedMs: Date.now() - started, stage: err.stage || 'lookup', status: err.response?.status || err.status || null, code: err.code || null, message: err.safeMessage || (err.code === 'ECONNABORTED' ? 'Request timed out' : 'Cart lookup failed'), response: err.safeResponse || null }));
    return null;
  });
  return cart || primary;
}

/**
 * WHMCS's DomainWhois API is backed by a legacy WHOIS probe. It returns
 * `status=error` for registrar-supported TLDs such as .shop and .dev, while
 * the cart checker uses the registrar's CheckAvailability implementation and
 * returns the definitive `isAvailable` value. Keep this server-side so no
 * registrar credentials or cart session state reaches the browser.
 */
async function cartDomainLookup(domain) {
  if (config.useMock || !config.whmcsUrl) return null;
  const base = config.whmcsUrl.replace(/\/+$/, '');
  let stage = 'session';
  try {
  const page = await axios.get(`${base}/cart.php?a=add&domain=${encodeURIComponent(domain)}`, {
    timeout: 15000,
    validateStatus: (status) => status >= 200 && status < 400,
  });
  const html = String(page.data || '');
  const tokenMatch = html.match(/csrfToken\s*=\s*['"]([a-f0-9]+)['"]/i)
    || html.match(/name=["']token["'][^>]*value=["']([a-f0-9]+)["']/i);
  if (!tokenMatch) { const err = new Error('missing token'); err.safeMessage = 'Cart page did not contain a CSRF token'; err.status = page.status; throw err; }
  const cookies = (page.headers['set-cookie'] || []).map((cookie) => cookie.split(';', 1)[0]).join('; ');
  const body = new URLSearchParams({ a: 'checkDomain', domain, token: tokenMatch[1] }).toString();
  stage = 'checkDomain';
  const checked = await axios.post(`${base}/cart.php`, body, {
    timeout: 15000,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookies ? { Cookie: cookies } : {}) },
    validateStatus: (status) => status >= 200 && status < 300,
  });
  const payload = typeof checked.data === 'string' ? JSON.parse(checked.data) : checked.data;
  const results = Array.isArray(payload && payload.result) ? payload.result : (payload && payload.result ? [payload.result] : []);
  const row = results.find((item) => String(item.domainName || '').toLowerCase() === domain);
  if (!row || typeof row.isAvailable !== 'boolean') { const err = new Error('unexpected response'); err.safeMessage = 'Cart response lacked a definitive availability result'; err.status = checked.status; throw err; }
  return { result: 'success', status: row.isAvailable ? 'available' : 'unavailable', available: row.isAvailable, source: 'whmcs-cart' };
  } catch (err) {
    err.stage = stage;
    // Only log a bounded provider error message, never raw HTML, cookies, or tokens.
    const data = err.response?.data;
    if (data && typeof data === 'object' && typeof data.error === 'string') err.safeResponse = data.error.replace(/[\r\n]/g, ' ').slice(0, 200);
    throw err;
  }
}

module.exports = { domainAvailability, lookupDomain, cartDomainLookup };
