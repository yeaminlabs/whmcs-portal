'use strict';

const crypto = require('crypto');
const express = require('express');
const axios = require('axios');
const countries = require('i18n-iso-countries');
const { requireLogin } = require('../middleware/auth');
const config = require('../config');
const gtokens = require('../lib/google-tokens');
const { cached, invalidate } = require('../lib/cache');

const router = express.Router();

const SCOPES = [
  'https://www.googleapis.com/auth/analytics.readonly',
  'https://www.googleapis.com/auth/webmasters.readonly',
];

const ANALYTICS_API = 'https://analyticsdata.googleapis.com/v1beta/properties/';
function searchConsoleApi(siteUrl) {
  return 'https://www.googleapis.com/webmasters/v3/sites/' + encodeURIComponent(siteUrl) + '/searchAnalytics/query';
}

function tokenFor(clientId, tool) {
  const d = gtokens.get(clientId);
  return d && d[tool] ? d[tool] : null;
}
function expired(token) {
  if (!token) return true;
  return Date.now() >= ((token.obtained_at || 0) + ((token.expires_in || 0) * 1000));
}

/** Swap an expired access token for a fresh one using the stored refresh_token.
 * Returns the refreshed token, or null when it cannot be refreshed. */
async function refresh(clientId, tool) {
  const d = gtokens.get(clientId);
  const token = d && d[tool];
  if (!token || !token.refresh_token) return null;
  try {
    const r = await axios.post('https://oauth2.googleapis.com/token', {
      refresh_token: token.refresh_token,
      client_id: config.googleClientId,
      client_secret: config.googleClientSecret,
      grant_type: 'refresh_token',
    });
    const fresh = {
      access_token: r.data.access_token,
      refresh_token: r.data.refresh_token || token.refresh_token,
      expires_in: r.data.expires_in || token.expires_in,
      obtained_at: Date.now(),
    };
    gtokens.set(clientId, tool, fresh);
    return fresh;
  } catch {
    return null;
  }
}

function isoDateDaysAgo(days) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function portalUrl() {
  return process.env.PORTAL_URL || 'https://app.snbdhost.com';
}

function authUrl(clientId, tool) {
  const params = new URLSearchParams({
    client_id: config.googleClientId,
    redirect_uri: portalUrl() + '/google/callback',
    scope: SCOPES.join(' '),
    response_type: 'code',
    access_type: 'offline',
    prompt: 'consent',
    state: JSON.stringify({ clientId, tool }),
  });
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + params;
}

router.get('/connect/:tool', requireLogin, (req, res) => {
  const tool = req.params.tool;
  if (!['analytics', 'searchconsole'].includes(tool)) {
    return res.status(400).render('error', { title: 'Error', message: 'Unknown tool.', back: '/' });
  }
  res.redirect(authUrl(req.session.clientId, tool));
});

router.get('/callback', async (req, res) => {
  const { code, state } = req.query;
  if (!code || !state) {
    return res.status(400).render('error', { title: 'Error', message: 'Missing OAuth parameters.', back: '/' });
  }
  let parsed;
  try { parsed = JSON.parse(state); } catch { return res.status(400).render('error', { title: 'Error', message: 'Invalid state.', back: '/' }); }
  if (parsed.clientId !== req.session.clientId) {
    return res.status(403).render('error', { title: 'Error', message: 'State mismatch.', back: '/' });
  }
  try {
    const tokenRes = await axios.post('https://oauth2.googleapis.com/token', {
      code,
      client_id: config.googleClientId,
      client_secret: config.googleClientSecret,
      redirect_uri: portalUrl() + '/google/callback',
      grant_type: 'authorization_code',
    });
    gtokens.set(req.session.clientId, parsed.tool, {
      access_token: tokenRes.data.access_token,
      refresh_token: tokenRes.data.refresh_token,
      expires_in: tokenRes.data.expires_in,
      obtained_at: Date.now(),
    });
    req.session.flash = { type: 'success', message: 'Google tool connected.' };
    res.redirect('/google/tools');
  } catch (e) {
    res.status(500).render('error', { title: 'Error', message: 'Failed to exchange OAuth code.', back: '/' });
  }
});

/** Ask Google to revoke the grant. Best effort: a failure must not block disconnecting. */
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

/** Per-session CSRF token for the disconnect form. Only the disconnect POST uses it. */
function csrfToken(req) {
  if (!req.session.googleCsrf) req.session.googleCsrf = crypto.randomBytes(32).toString('hex');
  return req.session.googleCsrf;
}

function csrfValid(req) {
  const sent = req.body && typeof req.body._csrf === 'string' ? req.body._csrf : '';
  const expected = req.session.googleCsrf || '';
  if (!sent || !expected) return false;
  const a = Buffer.from(sent);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Disconnecting changes state, so it is POST-only. A GET (old bookmark or link) changes nothing.
router.get('/disconnect/:tool', requireLogin, (req, res) => {
  res.redirect('/google/tools');
});

router.post('/disconnect/:tool', requireLogin, async (req, res) => {
  const tool = req.params.tool;
  if (!csrfValid(req)) {
    return res.status(403).render('error', { title: 'Error', message: 'Your session form expired. Go back and try again.', back: '/google/tools' });
  }
  if (!['analytics', 'searchconsole'].includes(tool)) {
    return res.status(400).render('error', { title: 'Error', message: 'Unknown tool.', back: '/google/tools' });
  }
  const clientId = req.session.clientId;
  const removed = tokenFor(clientId, tool);
  gtokens.del(clientId, tool);
  // Both tools request the same scopes in one grant, so revoking while the other
  // tool is still connected would silently break it. Revoke only with the last one.
  if (removed && gtokens.tools(clientId).length === 0) {
    await revokeAtGoogle(removed);
  }
  // Drop cached Search Console responses so a disconnected account's data is not served from memory.
  invalidate(`sc:sites:${clientId}`);
  invalidate(`sc:data:${clientId}:*`);
  req.session.flash = { type: 'success', message: 'Google tool disconnected.' };
  res.redirect('/google/tools');
});

router.get('/data/searchconsole/sites', requireLogin, async (req, res) => {
  const clientId = req.session.clientId;
  let token = tokenFor(clientId, 'searchconsole');
  if (!token) {
    return res.status(409).json({ error: 'not_connected', message: 'Connect Search Console first.' });
  }
  if (expired(token)) {
    const fresh = await refresh(clientId, 'searchconsole');
    if (!fresh) return res.status(409).json({ error: 'expired', message: 'Token for searchconsole expired; reconnect.' });
    token = fresh;
  }
  const authHeader = { Authorization: 'Bearer ' + token.access_token };
  try {
    const key = `sc:sites:${clientId}`;
    const sites = await cached(key, 60 * 60 * 1000, async () => {
      const r = await axios.get('https://www.googleapis.com/webmasters/v3/sites', { headers: authHeader });
      return (r.data.siteEntry || []).map((s) => ({ siteUrl: s.siteUrl, permissionLevel: s.permissionLevel }));
    });
    res.json({ sites });
  } catch (e) {
    if (e.response && (e.response.status === 403 || e.response.status === 401)) {
      return res.status(409).json({ error: 'no_sc_access', message: 'No access to Search Console sites. Reconnect Search Console.' });
    }
    res.status(502).json({ error: 'google_api_error', message: e.message });
  }
});

router.get('/data/:tool', requireLogin, async (req, res) => {
  const tool = req.params.tool;
  if (!['analytics', 'searchconsole'].includes(tool)) {
    return res.status(400).json({ error: 'Unknown tool.' });
  }
  let token = tokenFor(req.session.clientId, tool);
  if (!token) {
    return res.status(409).json({ error: 'not_connected', message: 'Connect ' + tool + ' first.' });
  }
  if (expired(token)) {
    const fresh = await refresh(req.session.clientId, tool);
    if (!fresh) return res.status(409).json({ error: 'expired', message: 'Token for ' + tool + ' expired; reconnect.' });
    token = fresh;
  }
  const authHeader = { Authorization: 'Bearer ' + token.access_token };
  try {
    let data;
    if (tool === 'analytics') {
      let propertyId = req.query.viewId;
      if (!propertyId) {
        const acctRes = await axios.get('https://analyticsadmin.googleapis.com/v1beta/accounts', { headers: authHeader });
        const accounts = acctRes.data.accounts || [];
        if (!accounts.length) return res.status(409).json({ error: 'no_ga4_account', message: 'No GA4 accounts found for this Google account.' });
        const propRes = await axios.get(
          'https://analyticsadmin.googleapis.com/v1beta/properties?filter=parent:' + accounts[0].name,
          { headers: authHeader }
        );
        const props = propRes.data.properties || [];
        if (!props.length) return res.status(409).json({ error: 'no_ga4_property', message: 'No GA4 properties found in ' + accounts[0].displayName + '.' });
        propertyId = props[0].name.split('/')[1];
      }
      const r = await axios.post(ANALYTICS_API + propertyId + ':runReport', {
        dateRanges: [{ startDate: '7daysAgo', endDate: 'today' }],
        metrics: [{ name: 'sessions' }, { name: 'screenPageViews' }],
        dimensions: [{ name: 'date' }],
      }, { headers: authHeader });
      data = r.data;
    } else {
      let siteUrl = req.query.siteUrl;
      const days = Math.min(Math.max(parseInt(req.query.days || '7', 10), 1), 365);
      const dimensions = req.query.dimensions || 'date';
      const endDate = isoDateDaysAgo(1);
      const startDate = isoDateDaysAgo(days);
      if (!siteUrl) {
        let sites;
        try {
          const sitesRes = await axios.get('https://www.googleapis.com/webmasters/v3/sites', { headers: authHeader });
          sites = sitesRes.data.siteEntry || [];
        } catch (e) {
          return res.status(409).json({ error: 'no_sc_site', message: 'No verified Search Console sites found. Add and verify a site at search.google.com/search-console.' });
        }
        if (!sites.length) return res.status(409).json({ error: 'no_sc_site', message: 'No verified Search Console sites found. Add and verify a site at search.google.com/search-console.' });
        siteUrl = sites[0].siteUrl;
      }
      const cacheKey = `sc:data:${req.session.clientId}:${encodeURIComponent(siteUrl)}:${days}:${dimensions}`;
      data = await cached(cacheKey, 60 * 60 * 1000, async () => {
        const r = await axios.post(searchConsoleApi(siteUrl), {
          startDate,
          endDate,
          dimensions: [dimensions],
          rowLimit: 250,
        }, { headers: authHeader });
        const rows = r.data.rows || [];

        // Single-dimension date call -> series + summary (trend chart + KPIs).
        // Isolated from breakdown dimensions so query/device/country never
        // leak into date keys or silently undercount past rowLimit.
        if (dimensions === 'date') {
          let totalClicks = 0, totalImpressions = 0;
          const series = rows.map((row) => {
            const c = Number(row.clicks || 0);
            const i = Number(row.impressions || 0);
            totalClicks += c;
            totalImpressions += i;
            return { date: row.keys[0], clicks: c, impressions: i };
          });
          const ctr = totalImpressions > 0 ? totalClicks / totalImpressions : 0;
          const position = rows.length > 0
            ? rows.reduce((s, row) => s + Number(row.position || 0), 0) / rows.length
            : 0;
          return {
            siteUrl,
            days,
            dimensions: 'date',
            summary: {
              clicks: totalClicks,
              impressions: totalImpressions,
              ctr,
              position,
            },
            series: series.reverse(),
          };
        }

        // Single-dimension breakdown call -> breakdowns.[dimension].
        // Each row's keys[0] is the actual value for the requested dimension.
        const breakdown = rows.map((r) => {
          const key = r.keys[0];
          const clicks = Number(r.clicks || 0);
          const impressions = Number(r.impressions || 0);
          const ctr = impressions > 0 ? clicks / impressions : 0;
          const position = Number(r.position || 0);
          return { [dimensions]: key, clicks, impressions, ctr, position, ...(dimensions === 'country' ? { countryCode: countries.alpha3ToAlpha2(String(key).toUpperCase()) || (/^[a-z]{2}$/i.test(key) ? key.toUpperCase() : null) } : {}) };
        });
        return {
          siteUrl,
          days,
          dimensions,
          breakdowns: { [dimensions]: breakdown },
        };
      });
    }
    res.json(data);
  } catch (e) {
    if (e.response && (e.response.status === 403 || e.response.status === 401)) {
      return res.status(409).json({ error: 'no_sc_access', message: 'No access to Search Console data for this site. Verify and authorize the site under this Google account at search.google.com/search-console, then reconnect.' });
    }
    res.status(502).json({ error: 'google_api_error', message: e.message });
  }
});

router.get('/tools', requireLogin, async (req, res) => {
  const connected = gtokens.tools(req.session.clientId);
  res.render('google-tools', {
    title: 'Connected Google Tools',
    connected,
    hasAnalytics: connected.includes('analytics'),
    hasSearchConsole: connected.includes('searchconsole'),
    csrfToken: csrfToken(req),
  });
});

module.exports = router;
