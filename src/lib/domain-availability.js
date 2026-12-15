'use strict';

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
 * DomainWhois is the normal WHMCS action. Some registrar integrations reject
 * that action for particular extensions even though CheckDomain supports them,
 * so retry the equivalent SLD/TLD request before reporting a lookup failure.
 */
async function lookupDomain(whmcs, domain) {
  const primary = await whmcs.call('DomainWhois', { domain });
  if (primary && primary.result === 'success') return primary;
  const labels = String(domain).split('.');
  const sld = labels.shift();
  const tld = labels.join('.');
  if (!sld || !tld) return primary;
  const fallback = await whmcs.call('CheckDomain', { sld, tld });
  return fallback && fallback.result === 'success' ? fallback : primary;
}

module.exports = { domainAvailability, lookupDomain };
