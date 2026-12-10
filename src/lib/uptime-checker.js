'use strict';

const dns = require('dns').promises;
const net = require('net');

function isPrivateIp(addr) {
  if (!addr) return true;
  if (net.isIPv4(addr)) {
    const parts = addr.split('.').map(Number);
    return (
      parts[0] === 10 ||
      parts[0] === 127 ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
      (parts[0] === 192 && parts[1] === 168) ||
      (parts[0] === 169 && parts[1] === 254) ||
      (parts[0] === 0) ||
      (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) ||
      addr === '255.255.255.255'
    );
  }
  if (net.isIPv6(addr)) {
    const low = addr.toLowerCase();
    return (
      low === '::1' ||
      low.startsWith('fc') || low.startsWith('fd') ||
      low.startsWith('fe80') ||
      low === '::' ||
      low.startsWith('::ffff:')
    );
  }
  return true;
}

async function assertPublicUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('Invalid URL'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Only http and https URLs are allowed');
  const host = parsed.hostname;
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('Private or reserved IP addresses are not allowed');
    return;
  }
  let addrs;
  try { addrs = await dns.resolve(host); } catch { throw new Error('Could not resolve hostname'); }
  for (const addr of addrs) {
    if (isPrivateIp(addr)) throw new Error('URL resolves to a private or reserved address');
  }
}

async function probe(url, timeoutMs) {
  const t0 = Date.now();
  try {
    await assertPublicUrl(url);
  } catch (e) {
    return { status: 'down', ms: 0, code: null, error: `Blocked: ${e.message}` };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 10000);
  try {
    const res = await fetch(url, { method: 'GET', signal: ctrl.signal, redirect: 'manual' });
    const ms = Date.now() - t0;
    const code = res.status;
    if (code >= 300 && code < 400) {
      const loc = res.headers.get('location');
      if (loc) {
        const abs = new URL(loc, url).href;
        await assertPublicUrl(abs);
        const rCtrl = new AbortController();
        const rTimer = setTimeout(() => rCtrl.abort(), Math.max(0, (timeoutMs || 10000) - (Date.now() - t0)));
        try {
          const r2 = await fetch(abs, { method: 'GET', signal: rCtrl.signal, redirect: 'manual' });
          const ms2 = Date.now() - t0;
          const code2 = r2.status;
          const ok2 = code2 >= 200 && code2 < 400;
          return { status: ok2 ? 'up' : 'down', ms: ms2, code: code2, error: ok2 ? null : `HTTP ${code2}` };
        } finally { clearTimeout(rTimer); }
      }
    }
    const ok = code >= 200 && code < 400;
    return { status: ok ? 'up' : 'down', ms, code, error: ok ? null : `HTTP ${code}` };
  } catch (e) {
    const ms = Date.now() - t0;
    return { status: 'down', ms, code: null, error: (e && e.message) ? e.message.slice(0, 200) : 'request failed' };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { probe, assertPublicUrl, isPrivateIp };
