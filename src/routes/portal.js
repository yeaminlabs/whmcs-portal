'use strict';

const express = require('express');
const axios = require('axios');
const https = require('https');
const crypto = require('crypto');
const whmcs = require('../lib/whmcs');
const config = require('../config');
const { requireLogin } = require('../middleware/auth');
const { cleanStr, cleanInt, isEmail } = require('../lib/validators');
const { nextParam, safeNext, signIn } = require('../lib/signin');
const { completeSignIn } = require('../lib/twofactor-gate');
const store = require('../lib/twofactor-store');
const catalog = require('../lib/catalog');
const pay = require('./pay');
const { missingRegistrarContact, registrarContactStatus } = require('./store');
const hasRegistration = (invoice) => { const v = invoice.items && invoice.items.item; return (Array.isArray(v) ? v : v ? [v] : []).some(x => x.type === 'DomainRegister'); };
const avatars = require('../lib/avatars');
const { ownedInvoice, ownedService, ownedDomain, ownedQuote, ownedTicket } = require('../lib/ownership');
const { cached } = require('../lib/cache');
const gtokens = require('../lib/google-tokens');
const { getClient, invalidateClient } = require('../lib/client');
const { countries } = require('../lib/countries');
const profile = require('../lib/profile');
const kb = require('../lib/kb');
const uptime = require('../lib/uptime');
const { domainAvailability } = require('../lib/domain-availability');
const { lookupDomain } = require('../lib/domain-availability');
const { DOMAIN_RE, normalizeDomain, tldOf } = require('../lib/domain');
const mailer = require('../lib/mailer');
const { bridge, bridgeError } = require('../lib/bridge');

const renewalRequestsInFlight = new Set();

const router = express.Router();
const GOOGLE_CLIENT_ID = config.googleClientId;

const MIN = 60 * 1000;
/** Global (not per-client) WHMCS lookups, cached; null when WHMCS fails and nothing is cached. */
const globalData = (action, ttlMs) => cached(`api:${action}`, ttlMs, async () => whmcs.assertSuccess(await whmcs.call(action, {}))).catch(() => null);

// Public health check (no login) — uses GetCurrencies per skill lightweight check
router.get('/health', async (req, res) => {
  try {
    const data = await whmcs.call('GetCurrencies', {}, { bypassBlocked: true });
    res.json({ ok: data.result === 'success', mock: require('../config').useMock, result: data.result });
  } catch (e) {
    res.status(500).json({ ok: false, error: 'WHMCS unreachable' });
  }
});

// Public register (parity with register.php) — must be before requireLogin
router.get('/register', (req, res) => res.render('register', { title: 'Register', error: null, next: nextParam(req.query.next) }));
router.post('/register', async (req, res) => {
  const t = res.locals.t;
  const next = nextParam(req.body.next);
  const firstname = cleanStr(req.body.firstname, 100);
  const lastname = cleanStr(req.body.lastname, 100);
  const email = cleanStr(req.body.email, 190).toLowerCase();
  const password = String(req.body.password || '');
  const fail = (status, error) => res.status(status).render('register', { title: 'Register', error, next });
  if (!firstname || !lastname || !isEmail(email) || password.length < 8 || password.length > 512) return fail(422, t('checkout.regInvalid'));
  try {
    // New accounts are billed in the currency the visitor was shopping in, as WHMCS's own cart does.
    const data = await whmcs.call('AddClient', {
      firstname, lastname, email, password2: password,
      address1: 'NA', city: 'NA', state: 'NA', postcode: '0000', country: 'US', phonenumber: '000',
      ...(req.displayCurrency ? { currency: String(req.displayCurrency.id) } : {}),
    });
    if (data.result !== 'success') return fail(422, data.message || t('checkout.regFailed'));
    const clientId = Number(data.clientid);
    if (!clientId) return fail(502, t('checkout.regFailed'));
    await signIn(req, {
      clientId,
      ...(Number(data.owner_id) ? { userId: Number(data.owner_id) } : {}),
      clientName: `${firstname} ${lastname}`.trim(),
      clientEmail: email,
      clientPicture: avatars.get(clientId),
    }, 'password', true);
    res.redirect(303, safeNext(next));
  } catch (e) { fail(500, t('checkout.regFailed')); }
});

/** Google profile photo URL from the ID token, accepted only from Google's image host. */
function googlePicture(url) {
  try {
    const u = new URL(String(url || ''));
    return u.protocol === 'https:' && /(^|\.)googleusercontent\.com$/.test(u.hostname) ? u.href.slice(0, 500) : null;
  } catch (e) {
    return null;
  }
}

// ---- Google login (verifies Google ID token via Google's public endpoint) ----
router.post('/auth/google', async (req, res) => {
  const idToken = cleanStr(req.body.id_token, 2000);
  if (!idToken) {
    return res.status(400).json({ error: 'Missing id_token' });
  }
  try {
    let payload;
    try {
      const verify = await axios.get('https://oauth2.googleapis.com/tokeninfo', {
        params: { id_token: idToken },
        timeout: 10000,
        httpsAgent: new https.Agent({ family: 4 }),
      });
      payload = verify.data;
    } catch (err) {
      return res.status(400).json({ error: 'Google could not verify this sign-in. Please try again.' });
    }
    if (payload.aud !== GOOGLE_CLIENT_ID) {
      return res.status(400).json({ error: 'Invalid audience' });
    }
    if (payload.iss !== 'accounts.google.com' && payload.iss !== 'https://accounts.google.com') {
      return res.status(400).json({ error: 'Invalid issuer' });
    }
    if (payload.exp && parseInt(payload.exp, 10) < Math.floor(Date.now() / 1000)) {
      return res.status(400).json({ error: 'Token expired' });
    }
    const email = String(payload.email || '').toLowerCase();
    if (!email) return res.status(400).json({ error: 'No email in token' });
    if (String(payload.email_verified) !== 'true') {
      return res.status(400).json({ error: 'Your Google email is not verified.' });
    }

    // Look up client in WHMCS by email
    const data = await whmcs.call('GetClientsDetails', { email });
    let client = data.client || {};
    let clientId = client.id || client.clientid || client.userid;
    if (data.result !== 'success' || !clientId) {
      if (req.body.intent !== 'signup') {
        return res.status(404).json({ error: 'No account found. Please create an account first.' });
      }
      const firstname = cleanStr(payload.given_name || payload.name || 'Google', 100);
      const lastname = cleanStr(payload.family_name || 'User', 100);
      const created = await whmcs.call('AddClient', {
        firstname, lastname, email, password2: crypto.randomBytes(32).toString('hex'),
        address1: 'NA', city: 'NA', state: 'NA', postcode: '0000', country: 'US', phonenumber: '000',
        ...(req.displayCurrency ? { currency: String(req.displayCurrency.id) } : {}),
      });
      if (created.result !== 'success' || !Number(created.clientid)) {
        return res.status(422).json({ error: 'Could not create your account. Please try again or sign in.' });
      }
      clientId = Number(created.clientid);
      client = { firstname, lastname, email };
    }
    if (!clientId) throw new Error('WHMCS did not return a client id.');

    let challenge = false;
    try {
      ({ challenge } = await completeSignIn(req, {
        clientId: Number(clientId),
        clientName: `${client.firstname || ''} ${client.lastname || ''}`.trim() || email,
        clientEmail: client.email || email,
        clientPicture: googlePicture(payload.picture) || avatars.get(clientId),
      }, 'Google', safeNext(req.body.next)));
    } catch (err) {
      return res.status(500).json({ error: 'Could not start session.' });
    }
    avatars.set(clientId, googlePicture(payload.picture));
    res.json({ ok: true, redirect: challenge ? '/login/2fa' : safeNext(req.body.next) });
  } catch (e) {
    res.status(400).json({ error: e.message || 'Google sign in failed' });
  }
});

router.use(requireLogin);

function listOf(obj, key) {
  // WHMCS returns { items: { item: [...] } } or single object
  if (!obj) return [];
  const v = obj[key];
  if (!v) return [];
  const inner = v[Object.keys(v)[0]];
  if (!inner) return [];
  return Array.isArray(inner) ? inner : [inner];
}


/**
 * Notification centre feed for the top bar: invoices that need attention, services/domains renewing soon,
 * and tickets with a staff reply. Read state lives in the browser (keyed by account); ids change when the
 * underlying thing changes (status, due date, new reply) so a changed item shows up as new again.
 */
const RENEW_WINDOW_DAYS = 30;
router.get('/notifications.json', async (req, res) => {
  try {
    const cid = req.session.clientId;
    const { t, fmtDate, price } = res.locals;
    const ticketsAllowed = !whmcs.isBlocked('GetSupportTickets');
    const [products, domains, invoices, tickets] = await Promise.all([
      whmcs.call('GetClientsProducts', { clientid: cid }).catch(() => null),
      whmcs.call('GetClientsDomains', { clientid: cid }).catch(() => null),
      whmcs.call('GetInvoices', { userid: cid, status: 'Unpaid', limitnum: 20 }).catch(() => null),
      ticketsAllowed ? whmcs.call('GetSupportTickets', { clientid: cid, status: 'Answered' }).catch(() => null) : null,
    ]);
    const today = new Date(new Date().toDateString());
    const days = (d) => Math.round((new Date(d) - today) / 86400000);
    const valid = (d) => d && !/^0000/.test(String(d)) && !Number.isNaN(new Date(d).getTime());
    const items = [];

    for (const i of listOf(invoices, 'invoices')) {
      if (!['Unpaid', 'Overdue'].includes(i.status)) continue;
      const overdue = i.status === 'Overdue' || (valid(i.duedate) && days(i.duedate) < 0);
      const n = i.invoicenum || i.id;
      items.push({
        id: `inv:${i.id}:${overdue ? 'overdue' : 'due'}`, type: overdue ? 'overdue' : 'due', rank: overdue ? 0 : 1,
        title: t(overdue ? 'notif.invOverdue' : 'notif.invDue', { n }),
        detail: t('notif.invDetail', { amount: price(i.balance || i.total, i.currencycode), date: valid(i.duedate) ? fmtDate(i.duedate) : '' }),
        date: i.duedate || i.date || '', href: `/invoices/${i.id}`,
      });
    }
    for (const tk of listOf(tickets, 'tickets')) {
      if (String(tk.status) !== 'Answered') continue;
      items.push({
        id: `tix:${tk.id}:${tk.lastreply || ''}`, type: 'ticket', rank: 2,
        title: t('notif.ticketReply'), detail: `#${tk.tid || tk.id} · ${tk.subject || ''}`.slice(0, 90),
        date: tk.lastreply || '', href: `/tickets/${tk.id}`,
      });
    }
    for (const s of listOf(products, 'products')) {
      if (s.status !== 'Active' || !valid(s.nextduedate)) continue;
      const d = days(s.nextduedate);
      if (d < 0 || d > RENEW_WINDOW_DAYS) continue;
      items.push({
        id: `ren:svc${s.id}:${s.nextduedate}`, type: 'renewal', rank: 3,
        title: t('notif.renewal', { name: s.name || s.groupname || '' }),
        detail: t('notif.renewDetail', { amount: price(s.recurringamount || s.amount, ''), date: fmtDate(s.nextduedate), days: d }),
        date: s.nextduedate, href: `/services/${s.id}`,
      });
    }
    for (const dm of listOf(domains, 'domains')) {
      const due = dm.expirydate || dm.nextduedate;
      if (dm.status !== 'Active' || !valid(due)) continue;
      const d = days(due);
      if (d < 0 || d > RENEW_WINDOW_DAYS) continue;
      items.push({
        id: `ren:dom${dm.id}:${due}`, type: 'renewal', rank: 3,
        title: t('notif.domainRenews', { name: dm.domainname || dm.domain || '' }),
        detail: t('notif.domainDetail', { date: fmtDate(due), days: d }),
        date: due, href: `/domains/${dm.id}`,
      });
    }
    items.sort((a, b) => a.rank - b.rank || String(a.date).localeCompare(String(b.date)));
    res.set('Cache-Control', 'no-store').json({ items: items.slice(0, 12).map(({ rank, ...rest }) => rest) });
  } catch (e) {
    res.status(200).json({ items: [] });
  }
});

/** Lowercased hostname without a leading www, for matching an uptime monitor URL to a service/domain. */
function normalizedHost(value) {
  let raw = String(value || '').trim();
  try {
    const url = new URL(raw.indexOf('://') === -1 ? 'https://' + raw : raw);
    return url.hostname.toLowerCase().replace(/^www\./, '');
  } catch (e) {
    return raw.toLowerCase().replace(/^www\./, '').replace(/\/+$/, '');
  }
}

const validDate = (d) => d && !/^0000/.test(String(d)) && !Number.isNaN(new Date(d).getTime());

/** Each active service's status, matched to its uptime monitor (if any) for a 24h figure and last-checked time. */
function buildServiceHealth(services, monitors) {
  return services.filter((s) => s.status === 'Active').slice(0, 5).map((s) => {
    const host = s.domain ? normalizedHost(s.domain) : '';
    const monitor = host ? monitors.find((m) => normalizedHost(m.url) === host) : null;
    return {
      id: s.id,
      name: s.name || s.groupname || '',
      domain: s.domain || '',
      href: `/services/${s.id}`,
      monitor: monitor ? { status: monitor.last_status, uptime24: monitor.uptime24, lastChecked: monitor.last_checked } : null,
    };
  });
}

/** Next few renewals across active services and domains, nearest due date first. */
function buildUpcomingRenewals(services, domains) {
  const fromServices = services.filter((s) => s.status === 'Active' && validDate(s.nextduedate)).map((s) => ({
    kind: 'service', name: s.name || s.groupname || '', date: s.nextduedate,
    amount: Number(s.recurringamount || s.amount) || 0, href: `/services/${s.id}`,
  }));
  const fromDomains = domains.filter((d) => d.status === 'Active' && validDate(d.expirydate || d.nextduedate)).map((d) => ({
    kind: 'domain', name: d.domainname || d.domain || '', date: d.expirydate || d.nextduedate,
    amount: Number(d.recurringamount || d.amount) || 0, href: `/domains/${d.id}`,
  }));
  const todayStart = new Date(new Date().toDateString());
  return [...fromServices, ...fromDomains]
    .sort((a, b) => new Date(a.date) - new Date(b.date))
    .slice(0, 4)
    .map((r) => ({ ...r, overdue: new Date(r.date) < todayStart }));
}

router.get(['/', '/dashboard'], async (req, res) => {
  try {
    const cid = req.session.clientId;
    const ticketsAllowed = !whmcs.isBlocked('GetSupportTickets');
    const [details, products, domains, invoices, tickets] = await Promise.all([
      getClient(req).catch(() => null),
      whmcs.call('GetClientsProducts', { clientid: cid }).catch(() => null),
      whmcs.call('GetClientsDomains', { clientid: cid }).catch(() => null),
      whmcs.call('GetInvoices', { userid: cid, limitnum: 5 }).catch(() => null),
      ticketsAllowed ? whmcs.call('GetSupportTickets', { clientid: cid }).catch(() => null) : null,
    ]);
    const serviceRows = listOf(products, 'products');
    const domainRows = listOf(domains, 'domains');
    const uptimeMonitors = uptime.listByClient(cid).map((m) => ({ ...m, uptime24: uptime.uptimePercent(m.id, 24) }));
    // The dashboard summary hides terminated/cancelled services and leads with the most recently registered one.
    const dashboardServices = serviceRows
      .filter((s) => !['Terminated', 'Cancelled'].includes(s.status))
      .sort((a, b) => (new Date(b.regdate || 0) - new Date(a.regdate || 0)) || ((Number(b.id) || 0) - (Number(a.id) || 0)));
    res.render('dashboard', {
      title: 'Dashboard',
      customer: (details && details.client) || { fullname: req.session.clientName, email: req.session.clientEmail },
      stats: (details && details.stats) || {},
      services: dashboardServices.slice(0, 5),
      serviceTotal: dashboardServices.length,
      domains: domainRows.slice(0, 5),
      invoices: listOf(invoices, 'invoices').slice(0, 5),
      tickets: listOf(tickets, 'tickets').slice(0, 5),
      ticketsUnavailable: !ticketsAllowed || Boolean(tickets && tickets.blocked),
      gtools: gtokens.tools(cid),
      uptimeMonitors,
      serviceHealth: buildServiceHealth(serviceRows, uptimeMonitors),
      upcomingRenewals: buildUpcomingRenewals(serviceRows, domainRows),
    });
  } catch (e) {
    res.render('error', { title: 'Dashboard', message: 'Could not load dashboard data.', back: '/login' });
  }
});

router.get('/services', async (req, res) => {
  try {
    const data = await whmcs.call('GetClientsProducts', { clientid: req.session.clientId });
    whmcs.assertSuccess(data);
    res.render('services', { title: 'My Services', services: listOf(data, 'products') });
  } catch (e) {
    res.render('error', { title: 'Services', message: e.message, back: '/' });
  }
});

router.get('/domains', async (req, res) => {
  try {
    const data = await whmcs.call('GetClientsDomains', { clientid: req.session.clientId });
    whmcs.assertSuccess(data);
    res.render('domains', { title: 'My Domains', domains: listOf(data, 'domains') });
  } catch (e) {
    res.render('error', { title: 'Domains', message: e.message, back: '/' });
  }
});

router.get('/invoices', async (req, res) => {
  try {
    const data = await whmcs.call('GetInvoices', { userid: req.session.clientId, limitnum: 50 });
    whmcs.assertSuccess(data);
    res.render('invoices', { title: 'My Invoices', invoices: listOf(data, 'invoices') });
  } catch (e) {
    res.render('error', { title: 'Invoices', message: e.message, back: '/' });
  }
});

const notFound = (res, back) => res.status(404).render('error', { title: 'Not found', message: 'We could not find that in your account.', back });

router.get('/invoices/:id', async (req, res) => {
  try {
    const invoice = await ownedInvoice(req.session.clientId, cleanInt(req.params.id));
    if (!invoice) return notFound(res, '/invoices');
    const items = invoice.items && invoice.items.item ? (Array.isArray(invoice.items.item) ? invoice.items.item : [invoice.items.item]) : [];
    // GA4 purchase: once per invoice, only when the invoice really is paid after an in-portal payment.
    if (['credit', 'card', 'bkash'].includes(req.query.paid) && String(invoice.status).toLowerCase() === 'paid') {
      const done = Array.isArray(req.session.trackedInvoices) ? req.session.trackedInvoices : [];
      if (!done.includes(invoice.invoiceid)) {
        req.session.trackedInvoices = done.concat(invoice.invoiceid).slice(-30);
        require('../lib/tracking').queue(req, require('../lib/tracking').invoicePurchaseEvent(invoice));
      }
    }
    let notice = ['credit', 'card', 'bkash', 'processing', 'check'].includes(req.query.paid) ? req.query.paid : null;
    // If the invoice is already paid in WHMCS, show thank-you even if the portal flagged it as 'check'
    if (notice === 'check' && String(invoice.status).toLowerCase() === 'paid') notice = 'bkash';
    res.render('invoice', { title: `Invoice #${invoice.invoicenum || invoice.invoiceid}`, invoice, items, notice });
  } catch (e) {
    res.render('error', { title: 'Invoice', message: e.message, back: '/invoices' });
  }
});

const ticketsUnavailable = (res) => res.render('tickets', { title: 'Support Tickets', tickets: [], ticketsUnavailable: true });

router.get('/tickets', async (req, res) => {
  try {
    if (whmcs.isBlocked('GetSupportTickets')) return ticketsUnavailable(res);
    const data = await whmcs.call('GetSupportTickets', { clientid: req.session.clientId });
    if (data && data.blocked) return ticketsUnavailable(res);
    whmcs.assertSuccess(data);
    res.render('tickets', { title: 'Support Tickets', tickets: listOf(data, 'tickets') });
  } catch (e) {
    res.render('error', { title: 'Tickets', message: e.message, back: '/' });
  }
});

router.get('/tickets/new', async (req, res) => {
  try {
    const depts = await globalData('GetSupportDepartments', 60 * MIN);
    res.render('ticket-new', { title: 'Open Ticket', error: null, departments: listOf(depts, 'departments') });
  } catch (e) {
    res.render('ticket-new', { title: 'Open Ticket', error: e.message, departments: [] });
  }
});

router.post('/tickets/new', async (req, res) => {
  try {
    const deptid = cleanInt(req.body.deptid, 1);
    const subject = cleanStr(req.body.subject, 200);
    const message = cleanStr(req.body.message, 5000);
    const priority = ['Low', 'Medium', 'High'].includes(req.body.priority) ? req.body.priority : 'Medium';
    const depts = await globalData('GetSupportDepartments', 60 * MIN).catch(() => null);
    const departments = listOf(depts, 'departments');
    if (!subject || !message) {
      return res.status(400).render('ticket-new', { title: 'Open Ticket', error: 'Subject and message are required.', departments });
    }
    // Never send `admin`: the client serialises every value as text, and WHMCS (PHP) reads the text
    // "false" as true, which opens the ticket as the API admin instead of as the customer.
    const data = await whmcs.call('OpenTicket', {
      clientid: req.session.clientId,
      deptid, subject, message, priority,
    });
    if (data.result !== 'success') {
      return res.status(400).render('ticket-new', { title: 'Open Ticket', error: data.message || 'Could not open ticket.', departments });
    }
    res.redirect('/tickets');
  } catch (e) {
    const depts = await globalData('GetSupportDepartments', 60 * MIN).catch(() => null);
    res.status(500).render('ticket-new', { title: 'Open Ticket', error: e.message, departments: listOf(depts, 'departments') });
  }
});

router.get('/tickets/:id', async (req, res) => {
  try {
    if (whmcs.isBlocked('GetSupportTicket')) return ticketsUnavailable(res);
    const ticket = await ownedTicket(req.session.clientId, cleanInt(req.params.id));
    if (!ticket && whmcs.isBlocked('GetSupportTicket')) return ticketsUnavailable(res);
    if (!ticket) return notFound(res, '/tickets');
    const replies = ticket.replies && ticket.replies.reply ? (Array.isArray(ticket.replies.reply) ? ticket.replies.reply : [ticket.replies.reply]) : [];
    res.render('ticket', { title: ticket.subject || `Ticket #${ticket.tid || ticket.ticketid}`, ticket, replies, error: null });
  } catch (e) {
    res.render('error', { title: 'Ticket', message: e.message, back: '/tickets' });
  }
});

router.post('/tickets/:id/reply', async (req, res) => {
  try {
    const ticket = await ownedTicket(req.session.clientId, cleanInt(req.params.id));
    if (!ticket) return notFound(res, '/tickets');
    const message = cleanStr(req.body.message, 5000);
    if (!message) return res.redirect(`/tickets/${ticket.ticketid}`);
    const data = await whmcs.call('AddTicketReply', { ticketid: ticket.ticketid, message, clientid: req.session.clientId });
    if (data.result !== 'success') throw new Error(data.message || 'Reply failed');
    res.redirect(`/tickets/${ticket.ticketid}`);
  } catch (e) {
    res.render('error', { title: 'Reply failed', message: e.message, back: '/tickets' });
  }
});

router.get('/cart', (req, res) => res.redirect(301, '/store'));
router.post('/cart', (req, res) => res.redirect(303, '/store'));

// Domain order: search (DomainWhois) → register (AddOrder) in the client's billing currency
const POPULAR_TLDS = ['com', 'net', 'org', 'xyz', 'com.bd', 'info', 'online', 'site', 'store', 'io'];

async function renderDomainOrder(req, res, extra = {}, status = 200) {
  const display = res.locals.displayCurrency;
  const account = res.locals.accountCurrency || display;
  const [tlds, paymethods] = await Promise.all([
    catalog.getTldPrices(display.id),
    catalog.paymentMethods(),
  ]);
  const popular = POPULAR_TLDS.filter((x) => tlds[x] && tlds[x].register != null).map((x) => ({ tld: x, ...tlds[x] }));
  res.status(status).render('domain-order', {
    title: 'Order Domain', popular, prefix: display.prefix, billCode: account.code,
    paymethods, result: null, query: '', error: null, ...extra,
  });
}

router.get('/order/domain', async (req, res) => {
  try { await renderDomainOrder(req, res); } catch (e) { res.render('error', { title: 'Order Domain', message: e.message, back: '/' }); }
});

router.post('/order/domain/check', async (req, res) => {
  const t = res.locals.t;
  let query = normalizeDomain(cleanStr(req.body.domain, 253));
  if (query && !query.includes('.')) query += '.com';
  try {
    if (!DOMAIN_RE.test(query)) return renderDomainOrder(req, res, { query, error: t('dom.invalid') }, 422);
    const whois = await lookupDomain(whmcs, query);
    if (whois.result !== 'success') return renderDomainOrder(req, res, { query, error: t('conf.checkFail') }, 502);
    const tlds = await catalog.getTldPrices(res.locals.displayCurrency.id);
    const tld = query.split('.').slice(1).join('.');
    const available = domainAvailability(whois);
    await renderDomainOrder(req, res, { query, result: { domain: query, available, price: available === true ? (tlds[tld] || null) : null } });
  } catch (e) { res.render('error', { title: 'Order Domain', message: e.message, back: '/order/domain' }); }
});

router.post('/order/domain', async (req, res) => {
  const t = res.locals.t;
  const domain = normalizeDomain(cleanStr(req.body.domain, 253));
  try {
    if (!DOMAIN_RE.test(domain)) return renderDomainOrder(req, res, { error: t('dom.invalid') }, 422);
    const regperiod = ['1', '2', '3', '5', '10'].includes(String(req.body.regperiod)) ? String(req.body.regperiod) : '1';
    const methods = await catalog.paymentMethods();
    const paymentmethod = cleanStr(req.body.paymentmethod, 60);
    if (!methods.some((m) => m.module === paymentmethod)) return renderDomainOrder(req, res, { query: domain, error: t('err.choosePayment') }, 422);
    const whois = await lookupDomain(whmcs, domain);
    if (whois.result !== 'success') return renderDomainOrder(req, res, { query: domain, error: t('conf.checkFail') }, 502);
    const available = domainAvailability(whois);
    if (available !== true) return renderDomainOrder(req, res, { query: domain, error: available === false ? t('conf.taken', { domain }) : t('do.unverified') }, 422);
    const data = await whmcs.call('AddOrder', {
      clientid: req.session.clientId, paymentmethod,
      'domain[0]': domain, 'domaintype[0]': 'register', 'regperiod[0]': regperiod,
    });
    invalidateClient(req.session.clientId);
    if (data.result !== 'success') throw new Error(data.message || t('err.orderFailed'));
    res.redirect(303, `/invoices/${data.invoiceid}/pay`);
  } catch (e) { renderDomainOrder(req, res, { query: domain, error: e.message }, 500).catch(() => res.render('error', { title: 'Order Domain', message: e.message, back: '/order/domain' })); }
});

router.get('/announcements', async (req, res) => {
  try {
    const data = await globalData('GetAnnouncements', 10 * MIN);
    const items = (() => {
      if (!data || !data.announcements) return [];
      const v = data.announcements.announcement;
      return Array.isArray(v) ? v : [v];
    })();
    res.render('announcements', { title: 'Announcements', items });
  } catch (e) {
    res.render('error', { title: 'Announcements', message: e.message, back: '/' });
  }
});

router.get('/kb', (req, res) => {
  res.render('kb', { title: 'Help Center', kbPage: true, items: kb.list(), categories: kb.categories() });
});

router.get('/kb/:slug', (req, res) => {
  const article = kb.get(req.params.slug);
  if (!article) return res.status(404).render('error', { title: 'Not found', message: res.locals.t('kb.notFound'), back: '/kb' });
  res.render('kb-article', { title: 'Help Center', docTitle: article.title, kbPage: true, article, related: kb.related(article) });
});

function renderProfile(req, res, customer, extra = {}) {
  res.render('profile', {
    title: 'Profile', customer, authProvider: req.session.authProvider || 'password', countries,
    dialCodes: profile.dialCodes, phone: profile.splitPhone(customer), customFields: profile.CUSTOM_FIELDS,
    customValues: profile.customValues(customer), updated: false, error: null, verify: null, ...extra,
  });
}

router.get('/profile', async (req, res) => {
  try {
    const data = await getClient(req);
    renderProfile(req, res, (data && data.client) || {}, { updated: req.query.updated === '1', verify: req.query.verify || null });
  } catch (e) {
    res.render('error', { title: 'Profile', message: e.message, back: '/' });
  }
});

router.post('/profile', async (req, res) => {
  const phoneIso = cleanStr(req.body.phone_country, 2).toUpperCase();
  const phoneInput = cleanStr(req.body.phonenumber, 50);
  try {
    const email = cleanStr(req.body.email, 190);
    const companyname = cleanStr(req.body.companyname, 150);
    const country = cleanStr(req.body.country, 2).toUpperCase();
    const fields = {
      clientid: req.session.clientId,
      firstname: cleanStr(req.body.firstname, 100),
      lastname: cleanStr(req.body.lastname, 100),
      email,
      phonenumber: profile.formatPhone(phoneIso, phoneInput),
      // An email address is never a company name (browser autofill puts it there).
      companyname: companyname.toLowerCase() === email.toLowerCase() ? '' : companyname,
      tax_id: cleanStr(req.body.tax_id, 64),
      address1: cleanStr(req.body.address1, 200),
      address2: cleanStr(req.body.address2, 200),
      city: cleanStr(req.body.city, 100),
      state: cleanStr(req.body.state, 100),
      postcode: cleanStr(req.body.postcode, 30),
      country: countries.some((c) => c.code === country) ? country : '',
    };
    if (!fields.firstname || !fields.lastname || !isEmail(email) || !fields.country) throw new Error(res.locals.t('prof.invalid'));

    const submitted = profile.CUSTOM_FIELDS.filter((f) => req.body[`customfield_${f.id}`] !== undefined);
    if (submitted.length) {
      // Start from the stored values so internal fields are sent back unchanged.
      const current = await whmcs.call('GetClientsDetails', { clientid: req.session.clientId });
      if (current.result !== 'success' || !current.client) throw new Error(current.message || 'Update failed');
      const values = profile.customValues(current.client);
      for (const f of submitted) {
        const v = cleanStr(req.body[`customfield_${f.id}`], 100);
        if (v === '' || f.options.includes(v)) values[f.id] = v;
      }
      fields.customfields = profile.encodeCustomFields(values);
    }

    const data = await whmcs.call('UpdateClient', fields);
    invalidateClient(req.session.clientId);
    if (data.result !== 'success') throw new Error(data.message || 'Update failed');
    res.redirect('/profile?updated=1');
  } catch (e) {
    const customfields = profile.CUSTOM_FIELDS.map((f) => ({ id: f.id, value: cleanStr(req.body[`customfield_${f.id}`], 100) }));
    renderProfile(req, res, { ...req.body, customfields }, { error: e.message, phone: { iso: phoneIso, national: phoneInput } });
  }
});

router.post('/profile/verify-email', requireLogin, async (req, res) => {
  const t = res.locals.t;
  const clientEmail = String(req.session.clientEmail || '').toLowerCase();
  if (!clientEmail || !isEmail(clientEmail)) return res.redirect('/profile?verify=err');
  try {
    const sent = await mailer.sendMail({
      to: clientEmail,
      subject: t('prof.verifySubject', { site: 'SNBD HOST' }),
      text: t('prof.verifyBody', { email: clientEmail }),
    });
    res.redirect('/profile?' + (sent ? 'verify=sent' : 'verify=err'));
  } catch (e) {
    res.redirect('/profile?verify=err');
  }
});


// ---- Full parity with portal.snbdhost.com ----
// Service detail + upgrade + cancel (snbdpanel / Hetzner / Proxmox style services)
router.get('/services/:id', async (req, res) => {
  try {
    const code = res.locals.displayCurrency.code;
    // siblingsOf needs the service's pid, so the catalog it reads is loaded alongside the ownership check.
    const [service] = await Promise.all([
      ownedService(req.session.clientId, cleanInt(req.params.id)),
      catalog.listGroups(code).catch(() => null),
    ]);
    if (!service) return notFound(res, '/services');
    const upgrades = await catalog.siblingsOf(service.pid, code).catch(() => []);
    res.render('service-detail', { title: service.name || 'Service', service, upgrades, ordered: null, error: null });
  } catch (e) { res.render('error', { title: 'Service', message: e.message, back: '/services' }); }
});
router.post('/services/:id/upgrade', async (req, res) => {
  try {
    const service = await ownedService(req.session.clientId, cleanInt(req.params.id));
    if (!service) return notFound(res, '/services');
    const data = await whmcs.call('UpgradeProduct', { serviceid: service.id, type: 'product', newproductid: cleanInt(req.body.newpid), newproductbillingcycle: service.billingcycle ? String(service.billingcycle).toLowerCase().replace(/[^a-z]/g, '') : 'monthly', paymentmethod: service.paymentmethod });
    if (data.result !== 'success') throw new Error(data.message || 'Upgrade failed');
    res.render('service-detail', { title: service.name || 'Service', service, upgrades: [], ordered: data, error: null });
  } catch (e) { res.render('error', { title: 'Upgrade failed', message: e.message, back: '/services' }); }
});

// Reuse a service's already-generated unpaid renewal invoice; otherwise ask
// WHMCS to create its native on-demand renewal order (WHMCS 8.8+).
router.post('/services/:id/renew', async (req, res) => {
  const serviceId = cleanInt(req.params.id);
  const clientId = req.session.clientId;
  if (!serviceId) return notFound(res, '/services');
  if (renewalRequestsInFlight.has(`${clientId}:${serviceId}`)) {
    return res.redirect(303, `/services/${serviceId}`);
  }
  const lockKey = `${clientId}:${serviceId}`;
  renewalRequestsInFlight.add(lockKey);
  try {
    const service = await ownedService(clientId, serviceId);
    if (!service) return notFound(res, '/services');
    if (service.status !== 'Active') throw new Error(res.locals.t('svc.renewUnavailable'));
    const cycle = String(service.billingcycle || '').toLowerCase().replace(/[^a-z]/g, '');
    if (!['monthly', 'quarterly', 'semiannually', 'annually', 'biennially', 'triennially'].includes(cycle)) {
      throw new Error(res.locals.t('svc.renewUnavailable'));
    }

    const invoiceRows = [];
    const invoicePageSize = 100;
    let invoiceTotal = Infinity;
    for (let limitstart = 0; limitstart < invoiceTotal && limitstart < 1000; limitstart += invoicePageSize) {
      const invoicesResult = await whmcs.call('GetInvoices', {
        userid: clientId, status: 'Unpaid', limitnum: invoicePageSize, limitstart,
      });
      if (!invoicesResult || invoicesResult.result !== 'success') {
        throw new Error(res.locals.t('svc.renewCheckFailed'));
      }
      const invoiceValue = invoicesResult.invoices && invoicesResult.invoices.invoice;
      const page = !invoiceValue ? [] : Array.isArray(invoiceValue) ? invoiceValue : [invoiceValue];
      invoiceRows.push(...page);
      invoiceTotal = Number(invoicesResult.totalresults || invoiceRows.length);
      if (!page.length) break;
    }
    // Fail closed rather than risk a duplicate if WHMCS reports more than the
    // bounded scan can safely inspect.
    if (invoiceTotal > invoiceRows.length) throw new Error(res.locals.t('svc.renewCheckFailed'));

    let invoice = null;
    for (const row of invoiceRows) {
      const invoiceId = cleanInt(row && (row.id || row.invoiceid));
      if (!invoiceId) continue;
      const detail = await whmcs.call('GetInvoice', { invoiceid: invoiceId });
      if (!detail || detail.result !== 'success' || String(detail.userid) !== String(clientId)) {
        throw new Error(res.locals.t('svc.renewCheckFailed'));
      }
      const itemValue = detail.items && detail.items.item;
      const items = !itemValue ? [] : Array.isArray(itemValue) ? itemValue : [itemValue];
      const containsService = items.some((item) => String(item.relid) === String(serviceId)
        && String(item.type || '').toLowerCase() === 'hosting');
      if (containsService && String(detail.status).toLowerCase() === 'unpaid') {
        invoice = detail;
        break;
      }
    }

    if (!invoice) {
      const paymentMethods = await catalog.paymentMethods();
      const serviceMethod = String(service.paymentmethod || '');
      const paymentmethod = paymentMethods.some((method) => method.module === serviceMethod)
        ? serviceMethod
        : (paymentMethods[0] && paymentMethods[0].module);
      if (!paymentmethod) throw new Error(res.locals.t('svc.renewPaymentUnavailable'));

      const order = await whmcs.call('AddOrder', {
        clientid: clientId,
        paymentmethod,
        'servicerenewals[0]': String(serviceId),
      });
      if (!order || order.result !== 'success' || !cleanInt(order.orderid) || !cleanInt(order.invoiceid)) {
        throw new Error(order && order.message || res.locals.t('svc.renewUnavailable'));
      }
      // AddOrder creates a pending WHMCS order; accept it without invoking a
      // provisioning action. WHMCS will apply the renewal when the invoice is paid.
      const accepted = await whmcs.call('AcceptOrder', {
        orderid: cleanInt(order.orderid), autosetup: false, sendemail: false,
      }, { retries: 1 });
      if (!accepted || accepted.result !== 'success') {
        throw new Error(accepted && accepted.message || res.locals.t('svc.renewUnavailable'));
      }
      invoice = await ownedInvoice(clientId, cleanInt(order.invoiceid));
      const newInvoiceItemValue = invoice && invoice.items && invoice.items.item;
      const newInvoiceItems = !newInvoiceItemValue ? [] : Array.isArray(newInvoiceItemValue) ? newInvoiceItemValue : [newInvoiceItemValue];
      const invoiceIsForService = newInvoiceItems.some((item) => String(item.relid) === String(serviceId)
        && String(item.type || '').toLowerCase() === 'hosting');
      if (!invoice || !invoiceIsForService || !['unpaid', 'paid'].includes(String(invoice.status).toLowerCase())) {
        throw new Error(res.locals.t('svc.renewCheckFailed'));
      }
    }

    const invoiceId = cleanInt(invoice.invoiceid || invoice.id);
    res.redirect(303, String(invoice.status).toLowerCase() === 'unpaid' ? `/invoices/${invoiceId}/pay` : `/invoices/${invoiceId}`);
  } catch (e) {
    res.status(422).render('error', {
      title: res.locals.t('svc.renew'), message: e.message,
      back: `/services/${serviceId}`,
    });
  } finally {
    renewalRequestsInFlight.delete(lockKey);
  }
});
const CANCEL_REASONS = new Set(['too_expensive', 'not_needed', 'switching_provider', 'performance', 'support', 'other']);

// Cancellation lives on its own page, not on the service dashboard, reached only via an explicit link.
router.get('/services/:id/cancel', async (req, res) => {
  try {
    const service = await ownedService(req.session.clientId, cleanInt(req.params.id));
    if (!service) return notFound(res, '/services');
    const upgrades = await catalog.siblingsOf(service.pid, res.locals.displayCurrency.code).catch(() => []);
    res.render('service-cancel', { title: res.locals.t('svc.cancel'), service, upgrades, error: null, cancelPage: true });
  } catch (e) { res.render('error', { title: 'Cancel', message: e.message, back: '/services' }); }
});

router.post('/services/:id/cancel', async (req, res) => {
  const t = res.locals.t;
  try {
    const service = await ownedService(req.session.clientId, cleanInt(req.params.id));
    if (!service) return notFound(res, '/services');
    // Only end-of-period cancellation is available through this self-service form.
    if (req.body.type !== undefined && req.body.type !== 'End of Billing Period') {
      return res.status(422).render('error', { title: 'Cancel failed', message: t('svc.cancelFail'), back: '/services' });
    }
    const type = 'End of Billing Period';

    const reasonCategory = CANCEL_REASONS.has(req.body.reasonCategory) ? req.body.reasonCategory : null;
    const reasonDetails = cleanStr(req.body.reasonDetails || '', 500).trim();
    if (!reasonCategory || reasonDetails.length < 20) throw new Error(t('svc.cancelReasonRequired'));

    // A short typed confirmation makes this a deliberate act, not a misclick — not a hidden/obstructed flow.
    const confirmName = cleanStr(req.body.confirmName || '', 253).trim().toLowerCase();
    const expected = String(service.domain || service.name || '').trim().toLowerCase();
    if (!expected || confirmName !== expected) throw new Error(t('svc.cancelConfirmMismatch'));

    const reason = `[${reasonCategory}] ${reasonDetails}`;

    const data = await whmcs.call('AddCancelRequest', { serviceid: service.id, type, reason });
    if (data.result !== 'success') throw new Error(data.message || t('svc.cancelFail'));
    req.session.flash = { type: 'ok', text: t('svc.cancelRequested') };
    res.redirect('/services');
  } catch (e) { res.render('error', { title: 'Cancel failed', message: e.message, back: '/services' }); }
});

// Domain detail: nameservers / lock / renew
async function fetchDomainExtras(domainid) {
  const [ns, lock] = await Promise.all([
    whmcs.call('DomainGetNameservers', { domainid }, { retries: 1 }).catch(() => null),
    whmcs.call('DomainGetLockingStatus', { domainid }, { retries: 1 }).catch(() => null),
  ]);
  return {
    nameservers: ns && ns.result === 'success' ? [1, 2, 3, 4, 5].map((n) => ns[`ns${n}`]).filter(Boolean) : null,
    lockstatus: lock && lock.result === 'success' ? lock.lockstatus : null,
  };
}
async function domainExtras(domain) {
  return Object.assign(domain, await fetchDomainExtras(domain.id));
}
router.get('/domains/:id', async (req, res) => {
  try {
    const id = cleanInt(req.params.id);
    const [domain, extras] = await Promise.all([
      ownedDomain(req.session.clientId, id),
      id ? fetchDomainExtras(id) : null,
    ]);
    if (!domain) return notFound(res, '/domains');
    Object.assign(domain, extras);
    res.render('domain-detail', { title: domain.domainname || 'Domain', domain, error: null, saved: req.query.saved === '1' });
  } catch (e) { res.render('error', { title: 'Domain', message: e.message, back: '/domains' }); }
});
router.post('/domains/:id/ns', async (req, res) => {
  try {
    const domain = await ownedDomain(req.session.clientId, cleanInt(req.params.id));
    if (!domain) return notFound(res, '/domains');
    const ns = [1, 2, 3, 4, 5].map((n) => cleanStr(req.body[`ns${n}`], 253).toLowerCase()).filter(Boolean);
    if (ns.length < 2 || ns.some((h) => !/^(?=.{3,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(h))) {
      await domainExtras(domain);
      return res.status(422).render('domain-detail', { title: domain.domainname || 'Domain', domain, error: res.locals.t('dom.nsInvalid'), saved: false });
    }
    const params = { domainid: domain.id };
    ns.forEach((h, i) => { params[`ns${i + 1}`] = h; });
    const data = await whmcs.call('DomainUpdateNameservers', params);
    if (data.result !== 'success') throw new Error(data.message || 'Nameserver update failed');
    res.redirect(`/domains/${domain.id}?saved=1`);
  } catch (e) { res.render('error', { title: 'Nameservers', message: e.message, back: '/domains' }); }
});
router.post('/domains/:id/lock', async (req, res) => {
  try {
    const domain = await ownedDomain(req.session.clientId, cleanInt(req.params.id));
    if (!domain) return notFound(res, '/domains');
    const data = await whmcs.call('DomainUpdateLockingStatus', { domainid: domain.id, lockstatus: req.body.lock === '0' ? '0' : '1' });
    if (data.result !== 'success') throw new Error(data.message || 'Could not change the lock');
    res.redirect(`/domains/${domain.id}?saved=1`);
  } catch (e) { res.render('error', { title: 'Lock', message: e.message, back: '/domains' }); }
});
router.post('/domains/:id/renew', async (req, res) => {
  try {
    const domain = await ownedDomain(req.session.clientId, cleanInt(req.params.id));
    if (!domain) return notFound(res, '/domains');
    const data = await whmcs.call('RenewDomain', { domainid: domain.id, regperiod: '1' });
    if (data.result !== 'success') throw new Error(data.message || 'Renew failed');
    res.redirect('/invoices');
  } catch (e) { res.render('error', { title: 'Renew', message: e.message, back: '/domains' }); }
});

// DNS management — calls the registrar module (e.g. Spaceship) through the SNBD bridge.
// Falls back to SSO when the bridge is not configured or the registrar does not support DNS.
router.get('/domains/:id/dns', async (req, res) => {
  try {
    const domain = await ownedDomain(req.session.clientId, cleanInt(req.params.id));
    if (!domain) return notFound(res, '/domains');
    if (!config.bridge.enabled) {
      return res.redirect(303, await ssoRedirect(req.session.clientId, `clientarea.php?action=domaindetails&domainid=${domain.id}&modop=custom&a=manage_dns`).catch(() => null) || `/domains/${domain.id}`);
    }
    let records = [];
    let dnsError = null;
    let bridgeSupported = true;
    try {
      const data = await bridge('domain.dns.get', { clientId: req.session.clientId, domainId: domain.id });
      records = data.records || [];
    } catch (e) {
      if (e.code === 'not_allowed') {
        bridgeSupported = false;
      } else {
        dnsError = e.message || res.locals.t('dns.loadFailed');
      }
    }
    if (!bridgeSupported) {
      return res.redirect(303, await ssoRedirect(req.session.clientId, `clientarea.php?action=domaindetails&domainid=${domain.id}&modop=custom&a=manage_dns`).catch(() => null) || `/domains/${domain.id}`);
    }
    res.render('domain-dns', {
      title: `DNS — ${domain.domainname || 'Domain'}`,
      domain, records, supported: true, dnsError: dnsError || (req.query.error ? decodeURIComponent(req.query.error) : null),
      saved: req.query.saved === '1',
    });
  } catch (e) { res.render('error', { title: 'DNS', message: e.message, back: '/domains' }); }
});

router.post('/domains/:id/dns', async (req, res) => {
  const id = cleanInt(req.params.id);
  try {
    const domain = await ownedDomain(req.session.clientId, id);
    if (!domain) return notFound(res, '/domains');
    if (!config.bridge.enabled) return res.redirect(303, `/domains/${id}`);

    // Parse records submitted as parallel arrays: hostname[], type[], address[], ttl[], priority[]
    const toArr = (v) => (Array.isArray(v) ? v : v != null ? [v] : []);
    const hostnames = toArr(req.body.hostname);
    const types = toArr(req.body.type);
    const addresses = toArr(req.body.address);
    const ttls = toArr(req.body.ttl);
    const priorities = toArr(req.body.priority);
    const records = [];
    for (let i = 0; i < types.length; i += 1) {
      const type = String(types[i] || '').toUpperCase();
      const address = String(addresses[i] || '').trim();
      if (!type || !address) continue;
      const rec = { hostname: String(hostnames[i] || '').trim(), type, address, ttl: parseInt(ttls[i], 10) || 3600 };
      if (type === 'MX') {
        const pri = parseInt(priorities[i], 10);
        rec.priority = Number.isNaN(pri) ? 10 : pri; // 0 is a valid MX priority
      }
      records.push(rec);
    }

    await bridge('domain.dns.save', { clientId: req.session.clientId, domainId: domain.id, records });
    res.redirect(303, `/domains/${domain.id}/dns?saved=1`);
  } catch (e) {
    const msg = encodeURIComponent(e.message || res.locals.t('dns.saveFailed'));
    res.redirect(303, `/domains/${id}/dns?error=${msg}`);
  }
});

// Quotes, pay, funds, emails, security
router.get('/quotes', async (req, res) => {
  const data = await whmcs.call('GetQuotes', { userid: req.session.clientId }).catch(() => null);
  const list = data && data.quotes ? (Array.isArray(data.quotes.quote) ? data.quotes.quote : [data.quotes.quote]) : [];
  res.render('quotes', { title: 'Quotes', quotes: list });
});
router.post('/quotes/:id/accept', async (req, res) => {
  try {
    const quote = await ownedQuote(req.session.clientId, cleanInt(req.params.id));
    if (!quote) return notFound(res, '/quotes');
    const data = await whmcs.call('AcceptQuote', { quoteid: quote.id });
    if (data.result !== 'success') throw new Error(data.message || 'Could not accept the quote');
    res.redirect(data.invoiceid ? `/invoices/${data.invoiceid}/pay` : '/invoices');
  } catch (e) { res.render('error', { title: 'Quote', message: e.message, back: '/quotes' }); }
});

// Payments run inside WHMCS's own gateway modules (bKash, Stripe, PayPal...),
// so the client is handed to the WHMCS invoice page with a one-time SSO login.
async function ssoRedirect(clientId, path) {
  const data = await whmcs.call('CreateSsoToken', { client_id: clientId, destination: 'sso:custom_redirect', sso_redirect_path: path });
  if (data.result !== 'success' || !data.redirect_url) throw new Error(data.message || 'SSO_FAILED');
  return data.redirect_url;
}

async function clientCredit(req) {
  const d = await getClient(req).catch(() => null);
  return Number(d && d.client && d.client.credit) || 0;
}

/** Parses a positive amount within [min, max], rounded to cents, or null if invalid. */
function cleanAmount(v, { min = 1, max = 1000000 } = {}) {
  const n = Number.parseFloat(v);
  if (!Number.isFinite(n)) return null;
  const rounded = Math.round(n * 100) / 100;
  return rounded >= min && rounded <= max ? rounded : null;
}

async function renderPay(req, res, invoice, error = null, status = 200) {
  const isDomainRegistration = hasRegistration(invoice);
  const contactStatus = isDomainRegistration ? await registrarContactStatus(req) : [];
  const missingFields = contactStatus.filter((f) => !f.present);
  const [allPaymethods, credit, card, bkash] = await Promise.all([
    catalog.paymentMethods(),
    clientCredit(req),
    config.stripe.enabled ? pay.stripeAmount(invoice).catch(() => null) : null,
    config.bkash.enabled ? pay.bkashAmounts(invoice).catch(() => null) : null,
  ]);
  // Keep Stripe selectable whenever it is enabled in WHMCS. Stripe performs
  // its own minimum-charge validation at submit time; hiding the method here
  // prevents customers from choosing card even when they explicitly want it.
  const paymethods = allPaymethods;
  const inApp = [config.stripe.enabled && pay.STRIPE_GATEWAY, config.bkash.enabled && pay.BKASH_GATEWAY].filter(Boolean);
  const failed = ['card', 'bkash', 'bkash-cancel'].includes(req.query.failed) ? req.query.failed : null;
  const charges = {};
  if (card) charges[pay.STRIPE_GATEWAY] = { amount: card.charge, code: card.currency.code };
  if (bkash) charges[pay.BKASH_GATEWAY] = { amount: bkash.total, code: 'BDT', feePercent: config.bkash.feePercent };
  res.status(status).render('invoice-pay', { title: 'Pay Invoice', invoice, paymethods, credit, error, inApp, failed, charges, missingFields, isDomainRegistration, contactStatus });
}

router.get('/invoices/:id/pay', async (req, res) => {
  try {
    const invoice = await ownedInvoice(req.session.clientId, cleanInt(req.params.id));
    if (!invoice) return notFound(res, '/invoices');
    if (invoice.status !== 'Unpaid') return res.redirect(`/invoices/${invoice.invoiceid}`);
    await renderPay(req, res, invoice);
  } catch (e) { res.render('error', { title: 'Pay Invoice', message: e.message, back: '/invoices' }); }
});

router.post('/invoices/:id/pay', async (req, res) => {
  let invoice = null;
  try {
    invoice = await ownedInvoice(req.session.clientId, cleanInt(req.params.id));
    if (!invoice) return notFound(res, '/invoices');
    if (invoice.status !== 'Unpaid') return res.redirect(`/invoices/${invoice.invoiceid}`);
    if (hasRegistration(invoice)) {
      let missing = await missingRegistrarContact(req);
      if (missing.length && req.body.contact_action === 'save') {
        const updates = {};
        for (const field of missing) { const value = cleanStr(req.body[field.name], 255); if (value) updates[field.name] = value; }
        if (Object.keys(updates).length !== missing.length) return renderPay(req, res, invoice, 'Complete all required contact details.', 422);
        const result = await whmcs.call('UpdateClient', { clientid: req.session.clientId, ...updates });
        if (result.result !== 'success') throw new Error('Could not save contact details.');
        invalidateClient(req.session.clientId);
        missing = await missingRegistrarContact(req);
        if (missing.length) return renderPay(req, res, invoice, 'Complete all required contact details.', 422);
        return res.redirect(303, `/invoices/${invoice.invoiceid}/pay`);
      }
      if (missing.length) return renderPay(req, res, invoice, 'Complete your contact details before payment.', 422);
    }
    const method = cleanStr(req.body.paymentmethod, 60);

    if (method === 'credit') {
      const credit = await clientCredit(req);
      const amount = Math.min(credit, Number(invoice.balance) || 0);
      if (amount <= 0) throw new Error(res.locals.t('err.noCredit'));
      const data = await whmcs.call('ApplyCredit', { invoiceid: invoice.invoiceid, amount: amount.toFixed(2) });
      invalidateClient(req.session.clientId);
      if (data.result !== 'success') throw new Error(data.message || res.locals.t('err.creditFail'));
      return res.redirect(303, `/invoices/${invoice.invoiceid}?paid=credit`);
    }

    const methods = await catalog.paymentMethods();
    if (!methods.some((m) => m.module === method)) throw new Error(res.locals.t('err.choosePayment'));
    if (method === pay.STRIPE_GATEWAY && config.stripe.enabled) {
      // Re-check at submit time so a stale page cannot send a too-small charge
      // to the card route after the invoice balance changed.
      const card = await pay.stripeAmount(invoice);
      if (!pay.isChargeableAmount(card.minor)) {
        return renderPay(req, res, invoice, res.locals.t('card.tooSmall'), 422);
      }
      return res.redirect(303, `/invoices/${invoice.invoiceid}/pay/card`);
    }
    if (method === pay.BKASH_GATEWAY && config.bkash.enabled) {
      return pay.startBkash(req, res, invoice).catch((err) => {
        console.error('[pay] bkash start failed:', err.message);
        return renderPay(req, res, invoice, res.locals.t('pay.bkashUnavailable'), 502);
      });
    }
    if (invoice.paymentmethod !== method) {
      const upd = await whmcs.call('UpdateInvoice', { invoiceid: invoice.invoiceid, paymentmethod: method });
      if (upd.result !== 'success') throw new Error(upd.message || res.locals.t('err.switchMethod'));
    }
    res.redirect(303, await ssoRedirect(req.session.clientId, `viewinvoice.php?id=${invoice.invoiceid}`));
  } catch (e) {
    if (!invoice) return res.render('error', { title: 'Pay Invoice', message: e.message, back: '/invoices' });
    await renderPay(req, res, invoice, e.message === 'SSO_FAILED' ? res.locals.t('err.sso') : e.message, 422).catch(() => res.render('error', { title: 'Pay Invoice', message: e.message, back: '/invoices' }));
  }
});

router.get('/funds', async (req, res) => {
  res.render('funds', { title: 'Add Funds', credit: await clientCredit(req) });
});
router.post('/funds', async (req, res) => {
  try {
    const amount = cleanAmount(req.body.amount, { min: 50, max: 500000 });
    if (!amount) throw new Error(res.locals.t('funds.invalidAmount'));
    // AddFunds creates a real WHMCS invoice for a credit top-up (same item type
    // WHMCS's own clientarea.php?action=addfunds page uses); paying it in-app
    // through the normal invoice-pay flow makes WHMCS credit the client's
    // account balance exactly as if they had paid through WHMCS directly.
    const data = await whmcs.call('AddFunds', { clientid: req.session.clientId, description: 'Add Funds', amount: amount.toFixed(2) });
    if (data.blocked) {
      // The WHMCS API role in use does not have AddFunds enabled. Fall back to
      // WHMCS's own hosted add-funds page instead of dead-ending the customer.
      return res.redirect(303, await ssoRedirect(req.session.clientId, 'clientarea.php?action=addfunds'));
    }
    if (data.result !== 'success' || !data.invoiceid) throw new Error(data.message || res.locals.t('funds.failed'));
    res.redirect(303, `/invoices/${data.invoiceid}/pay`);
  } catch (e) {
    req.session.flash = { type: 'err', text: e.message === 'SSO_FAILED' ? res.locals.t('err.sso') : e.message };
    res.redirect(303, '/funds');
  }
});
router.get('/emails', async (req, res) => {
  const data = await whmcs.call('GetEmails', { clientid: req.session.clientId }).catch(() => null);
  const list = data && data.emails ? (Array.isArray(data.emails.email) ? data.emails.email : [data.emails.email]) : [];
  res.render('emails', { title: 'Email History', emails: list });
});
router.post('/security', async (req, res) => {
  const fail = (error) => res.status(422).render('security', { title: 'Security', error, done: false, twoFactor: store.status(req.session.clientId).enabled, backupCodesLeft: 0, tfNotice: null });
  if (req.session.impersonating) return fail(res.locals.t('err.pwFail'));
  try {
    const current = String(req.body.currentpw || '');
    const next = String(req.body.newpw || '');
    if (next.length < 8 || !/[a-z]/i.test(next) || !/[0-9]/.test(next)) return fail(res.locals.t('sec.rule'));
    if (next !== String(req.body.confirmpw || '')) return fail(res.locals.t('err.pwMatch'));
    const check = await whmcs.call('ValidateLogin', { email: req.session.clientEmail, password2: current });
    if (check.result !== 'success') return fail(res.locals.t('err.pwCurrent'));
    // WHMCS 8+ stores login credentials on User records. UpdateClient ignores
    // password2, so use the signed bridge operation that invokes the WHMCS
    // User model and verifies it belongs to this client account.
    const changed = await bridge('user.password.change', {
      clientId: Number(req.session.clientId), userId: Number(check.userid), password: next,
    });
    if (!changed || changed.updated !== true) return fail(res.locals.t('err.pwFail'));
    // Treat the API's mutation response as provisional until the new credential
    // successfully authenticates against WHMCS.
    const verified = await whmcs.call('ValidateLogin', { email: req.session.clientEmail, password2: next });
    if (verified.result !== 'success' || Number(verified.userid) !== Number(check.userid)) {
      return fail(res.locals.t('err.pwFail'));
    }
    res.render('security', { title: 'Security', error: null, done: true, twoFactor: store.status(req.session.clientId).enabled, backupCodesLeft: 0, tfNotice: null });
  } catch (e) { fail(res.locals.t('err.pwFail')); }
});
router.post('/tickets/:id/close', async (req, res) => {
  try {
    const ticket = await ownedTicket(req.session.clientId, cleanInt(req.params.id));
    if (!ticket) return notFound(res, '/tickets');
    await whmcs.call('UpdateTicket', { ticketid: ticket.ticketid, status: 'Closed' });
    res.redirect('/tickets');
  } catch (e) { res.render('error', { title: 'Ticket', message: e.message, back: '/tickets' }); }
});

// Status, contact, affiliates (parity with live theme); Downloads lives in routes/downloads.js
const uptimerobot = require('../lib/uptimerobot');
const mockUptime = require('../lib/mock-uptime');

/** MOCK_MODE always uses fixtures; implicit mock mode (no WHMCS credentials) only when UptimeRobot is not configured. */
const networkStatus = () => (config.mockMode || (config.useMock && !config.uptimerobot.enabled)
  ? Promise.resolve(mockUptime.buildMockStatus())
  : uptimerobot.getStatus());

router.get('/status', async (req, res) => {
  const status = await networkStatus();
  res.render('status', { title: 'Network Status', status, servers: [] });
});
router.get('/status.json', async (req, res) => {
  const status = await networkStatus();
  res.set('Cache-Control', 'no-store').json(status);
});
const contactInfo = require('../content/contact');
router.get('/contact', (req, res) => res.render('contact', { title: 'Contact', error: null, done: false, info: contactInfo }));
router.post('/contact', async (req, res) => {
  const name = cleanStr(req.body.name, 100);
  const email = cleanStr(req.body.email, 190);
  const message = cleanStr(req.body.message, 2000);
  await whmcs.call('SendContact', { name, email, message }).catch(() => null);
  await mailer.sendMail({
    to: contactInfo.email.address,
    replyTo: email,
    subject: `Website contact from ${name || 'visitor'}`,
    text: `Name: ${name || '—'}\nEmail: ${email || '—'}\n\n${message}`,
  }).catch((e) => console.warn('[mailer] contact message failed:', e.message));
  res.render('contact', { title: 'Contact', error: null, done: true, info: contactInfo });
});
// Affiliates live in routes/affiliates.js

module.exports = router;

