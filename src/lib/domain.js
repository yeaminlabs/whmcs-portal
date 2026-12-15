'use strict';

// Labels are deliberately ASCII here: internationalized domains arrive at the
// registrar as punycode (for example xn--name.xn--p1ai).
const DOMAIN_RE = /^(?=.{4,253}$)(?!.*\.[a-z0-9]$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function normalizeDomain(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/.*$/, '')
    .replace(/\.+$/, '');
}

function isValidDomain(value) {
  return DOMAIN_RE.test(normalizeDomain(value));
}

function tldOf(domain) {
  return normalizeDomain(domain).split('.').slice(1).join('.');
}

module.exports = { DOMAIN_RE, normalizeDomain, isValidDomain, tldOf };
