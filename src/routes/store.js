'use strict';

/**
 * Store — mirrors portal.snbdhost.com/store order flow:
 *   group page → configure (domain step for hosting, server fields for VPS,
 *   billing cycle for all) → AddOrder → pay invoice.
 *
 * Browsing and configuring are public. A guest's configured order waits in
 * the session (pendingOrder) until they log in or register at /checkout.
 */
const express = require('express');
const { randomBytes, timingSafeEqual } = require('crypto');
const whmcs = require('../lib/whmcs');
const catalog = require('../lib/catalog');
const { requireLogin } = require('../middleware/auth');
const { cleanStr, cleanInt } = require('../lib/validators');
const currency = require('../lib/currency');
const { invalidateClient } = require('../lib/client');
const { applyPrefs } = require('../lib/prefs');
const tracking = require('../lib/tracking');
const { domainAvailability, lookupDomain } = require('../lib/domain-availability');
const { DOMAIN_RE, normalizeDomain, tldOf } = require('../lib/domain');

const router = express.Router();

const HOSTNAME_RE = /^(?=.{3,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const NS_PREFIX_RE = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/;
const PENDING_TTL = 2 * 60 * 60 * 1000;

const queryStr = (v) => (typeof v === 'string' ? v : '');

/** Guests have no account currency, so they are billed in the display currency. */
async function currencies(req) {
  const account = (await currency.accountCurrency(req)) || req.displayCurrency;
  const display = req.displayCurrency || account;
  return { account, display, differs: display.code !== account.code };
}

const paymentMethods = () => catalog.paymentMethods();
const REGISTRAR_FIELDS = { firstname: 'First name', lastname: 'Last name', address1: 'Address', city: 'City', country: 'Country', phonenumber: 'Phone' };
const registrationOrder = (pending) => ['register', 'transfer'].includes(pending?.form?.domainoption);
/** Full registrant-contact status (present + missing), for the ICANN-required fields. */
async function registrarContactStatus(req) {
  const data = await whmcs.call('GetClientsDetails', { clientid: req.session.clientId });
  if (data.result !== 'success' || !data.client) throw new Error('Could not verify registration contact details.');
  return Object.entries(REGISTRAR_FIELDS).map(([name, label]) => {
    const value = String(data.client[name] || (name === 'phonenumber' ? data.client.phone || '' : '')).trim();
    return { name, label, present: !!value, value };
  });
}
async function missingRegistrarContact(req) {
  return (await registrarContactStatus(req)).filter((f) => !f.present).map(({ name, label }) => ({ name, label }));
}

router.use(['/store', '/checkout'], (req, res, next) => {
  res.locals.publicPage = !req.session.clientId;
  next();
});

/** `?cur=` / `?lang=` on a public link: store the preference, then drop it from the URL. */
async function prefsFromQuery(req, res, next) {
  if (req.query.cur == null && req.query.lang == null) return next();
  try {
    await applyPrefs(req, res, { cur: queryStr(req.query.cur), lang: queryStr(req.query.lang) });
  } catch (e) {
    console.warn('[store] prefs from query:', e.message);
  }
  const url = new URL(req.originalUrl, 'http://portal.invalid');
  url.searchParams.delete('cur');
  url.searchParams.delete('lang');
  res.redirect(302, url.pathname + url.search);
}

/** WHMCS-style links (/order?pid=, /cart.php?a=add&pid=) → the canonical configure page. */
router.get(['/order', '/cart.php', '/cart'], async (req, res) => {
  try {
    await applyPrefs(req, res, { cur: queryStr(req.query.cur), lang: queryStr(req.query.lang) });
    const pid = cleanInt(queryStr(req.query.pid));
    if (!pid) return res.redirect(302, '/store');
    const groups = await catalog.listGroups(req.displayCurrency.code);
    for (const group of groups) {
      const product = group.products.find((p) => p.pid === pid);
      if (!product) continue;
      const wanted = queryStr(req.query.cycle || req.query.billingcycle).toLowerCase();
      const cycle = product.pricing.cycles.find((c) => c.id === wanted);
      const url = `/store/${encodeURIComponent(group.slug)}/${encodeURIComponent(product.slug)}`;
      return res.redirect(302, cycle ? `${url}?cycle=${cycle.id}` : url);
    }
    res.redirect(302, '/store');
  } catch (e) {
    res.redirect(302, '/store');
  }
});

router.get('/store', prefsFromQuery, async (req, res) => {
  try {
    const { display } = await currencies(req);
    const groups = await catalog.listGroups(display.code);
    res.render('store', { title: 'Order Services', groups, families: catalog.FAMILIES });
  } catch (e) {
    res.render('error', { title: 'Order Services', message: `Could not load the store: ${e.message}`, back: '/' });
  }
});

router.get('/store/complete', requireLogin, (req, res) => {
  const order = req.session.lastOrder;
  if (!order) return res.redirect('/store');
  res.render('store-complete', { title: 'Order Complete', order });
});

router.post('/store/domain-check', async (req, res) => {
  const domain = normalizeDomain(req.body && req.body.domain);
  if (!DOMAIN_RE.test(domain)) return res.status(400).json({ ok: false, error: res.locals.t('dom.invalid') });
  try {
    const { display } = await currencies(req);
    const [whois, tlds] = await Promise.all([
      lookupDomain(whmcs, domain),
      catalog.getTldPrices(display.id),
    ]);
    if (whois.result !== 'success') throw new Error(whois.message || 'Lookup failed');
    const price = tlds[tldOf(domain)] || null;
    const available = domainAvailability(whois);
    res.json({ ok: true, domain, available, register: available === true && price ? price.register : null, transfer: available === true && price ? price.transfer : null });
  } catch (e) {
    res.status(502).json({ ok: false, error: res.locals.t('conf.checkFail') });
  }
});

router.get('/store/:group', prefsFromQuery, async (req, res) => {
  try {
    const { display } = await currencies(req);
    const [group, groups] = await Promise.all([
      catalog.getGroup(req.params.group, display.code),
      catalog.listGroups(display.code),
    ]);
    if (!group.products.length) {
      return res.status(404).render('error', { title: 'Not found', message: 'That product category is not available.', back: '/store' });
    }
    res.render('store-group', { title: 'Order Services', group, groups, families: catalog.FAMILIES });
  } catch (e) {
    res.render('error', { title: 'Order Services', message: `Could not load plans: ${e.message}`, back: '/store' });
  }
});

async function renderConfigure(req, res, { form = {}, error = null, status = 200 } = {}) {
  const { account, display, differs } = await currencies(req);
  const found = await catalog.getProduct(req.params.group, req.params.product, display.code);
  if (!found) {
    return res.status(404).render('error', { title: 'Not found', message: 'That plan is not available to order.', back: '/store' });
  }
  const hosting = found.product.kind === 'hosting';
  const [methods, tlds, billFound, billTlds] = await Promise.all([
    paymentMethods(),
    hosting ? catalog.getTldPrices(display.id) : Promise.resolve({}),
    differs ? catalog.getProduct(req.params.group, req.params.product, account.code) : Promise.resolve(null),
    differs && hosting ? catalog.getTldPrices(account.id) : Promise.resolve(null),
  ]);
  const billing = billFound ? {
    code: account.code,
    prefix: billFound.product.pricing.prefix,
    cycles: Object.fromEntries(billFound.product.pricing.cycles.map((c) => [c.id, { price: c.price, setup: c.setup }])),
    tlds: billTlds || {},
  } : null;
  let promoData = null;
  if (form.promocode) {
    try {
      promoData = await validatePromoCode(res.locals.t, form.promocode);
    } catch (_) { /* invalid code — ignore on reload */ }
  }
  res.status(status).render('store-configure', {
    title: 'Order Services', group: found.group, product: found.product,
    paymethods: methods, tlds, billing, form: withoutSecrets(form), error, promoData,
  });
}

function readForm(b = {}) {
  return {
    billingcycle: cleanStr(b.billingcycle, 20),
    paymentmethod: cleanStr(b.paymentmethod, 60),
    domainoption: cleanStr(b.domainoption, 20),
    domain: normalizeDomain(b.domain),
    eppcode: cleanStr(b.eppcode, 100),
    hostname: cleanStr(b.hostname, 253).toLowerCase(),
    rootpw: typeof b.rootpw === 'string' ? b.rootpw : '',
    ns1prefix: cleanStr(b.ns1prefix || 'ns1', 30).toLowerCase(),
    ns2prefix: cleanStr(b.ns2prefix || 'ns2', 30).toLowerCase(),
    promocode: cleanStr(b.promocode, 50),
  };
}

/**
 * Validate a promotion against WHMCS before an invoice is created. Returns
 * `{ code, type, value }` for the promotion, or `{ unverified: true }` when the
 * API role cannot read promotions (WHMCS still checks the code when the order is placed).
 */
async function validatePromoCode(t, code) {
  const value = cleanStr(code, 50);
  if (!value) return null;
  const data = await whmcs.call('GetPromotions', { code: value });
  if (data && data.blocked) return { code: value, unverified: true };
  if (!data || data.result !== 'success') throw new Error(data && data.message ? data.message : t('err.promoInvalid'));
  const rows = data.promotions && (data.promotions.promotion || data.promotions);
  const list = Array.isArray(rows) ? rows : (rows && rows.code ? [rows] : []);
  if (!list.length) throw new Error(t('err.promoInvalid'));
  const promo = list[0];
  return { code: String(promo.code || value), type: String(promo.type || ''), value: Number(promo.value) || 0 };
}

const withoutSecrets = ({ rootpw, eppcode, ...rest }) => rest;

/**
 * The discount a validated promotion applies to a subtotal, for the handful of WHMCS
 * promotion types whose effect is computable from GetPromotions alone (percentage,
 * fixed amount, free setup). Other types — e.g. "Price Override", which sets a new
 * price per product/cycle that WHMCS does not expose through this API — return no
 * discount; WHMCS still applies them correctly when the order is placed.
 */
function promoDiscount(promo, subtotal, setup) {
  if (!promo || promo.unverified) return { amount: 0, percent: null };
  const type = String(promo.type || '').toLowerCase();
  if (type.includes('percent')) return { amount: Math.min(subtotal, (subtotal * promo.value) / 100), percent: promo.value };
  if (type.includes('fixed') || type.includes('amount')) return { amount: Math.min(subtotal, promo.value), percent: null };
  if (type.includes('free') || type.includes('setup')) return { amount: Math.min(subtotal, setup), percent: null };
  return { amount: 0, percent: null };
}

/** A guest's configured order, or null. An expired one is dropped with a notice. */
function pendingOrder(req) {
  const p = req.session.pendingOrder;
  if (p && Date.now() - Number(p.createdAt) < PENDING_TTL) return p;
  if (p) {
    delete req.session.pendingOrder;
    req.session.flash = { type: 'info', key: 'checkout.expired' };
  }
  return null;
}

/**
 * Checks an order the way WHMCS will, without anything client-specific, and
 * builds the AddOrder parameters (minus clientid). Throws with a user-facing message.
 */
async function validateOrder(t, { group, product: productSlug, form }, currencyCode) {
  const found = await catalog.getProduct(group, productSlug, currencyCode);
  if (!found) throw new Error(t('err.planGone'));
  const { product } = found;

  const cycle = product.pricing.cycles.find((c) => c.id === form.billingcycle);
  if (!cycle) throw new Error(t('err.chooseCycle'));
  const methods = await paymentMethods();
  if (!methods.some((m) => m.module === form.paymentmethod)) throw new Error(t('err.choosePayment'));
  await validatePromoCode(t, form.promocode);

  const params = {
    paymentmethod: form.paymentmethod,
    'pid[0]': String(product.pid),
    'billingcycle[0]': cycle.id,
  };
  if (form.promocode) params.promocode = form.promocode;

  if (product.kind === 'hosting') {
    if (!['register', 'transfer', 'owndomain'].includes(form.domainoption)) throw new Error(t('err.chooseDomain'));
    if (!DOMAIN_RE.test(form.domain)) throw new Error(t('dom.invalid'));
    params['domain[0]'] = form.domain;
    if (form.domainoption === 'register') {
      const whois = await lookupDomain(whmcs, form.domain);
      if (whois.result !== 'success') throw new Error(t('conf.checkFail'));
      if (domainAvailability(whois) !== true) throw new Error(t('conf.taken', { domain: form.domain }));
      params['domaintype[0]'] = 'register';
      params['regperiod[0]'] = '1';
    } else if (form.domainoption === 'transfer') {
      params['domaintype[0]'] = 'transfer';
      params['regperiod[0]'] = '1';
      if (form.eppcode) params['eppcode[0]'] = form.eppcode;
    }
  } else if (product.kind === 'server') {
    const { rootpw } = form;
    if (!HOSTNAME_RE.test(form.hostname)) throw new Error(t('err.hostname'));
    if (rootpw.length < 8 || rootpw.length > 64 || !/[a-z]/.test(rootpw) || !/[A-Z]/.test(rootpw) || !/[0-9]/.test(rootpw)) {
      throw new Error(t('err.rootpw'));
    }
    if (!NS_PREFIX_RE.test(form.ns1prefix) || !NS_PREFIX_RE.test(form.ns2prefix)) throw new Error(t('err.nsPrefix'));
    params['hostname[0]'] = form.hostname;
    params['rootpw[0]'] = rootpw;
    params['ns1prefix[0]'] = form.ns1prefix;
    params['ns2prefix[0]'] = form.ns2prefix;
  }
  return { found, cycle, params };
}

/** The cart (product, plan, payment method) behind an order form, for funnel tracking; null if it cannot be resolved. */
async function cartContext(req, order) {
  try {
    const { account } = await currencies(req);
    const found = await catalog.getProduct(order.group, order.product, account.code);
    const cycle = found && found.product.pricing.cycles.find((c) => c.id === order.form.billingcycle);
    return found && cycle ? { found, cycle, method: order.form.paymentmethod } : null;
  } catch (e) {
    return null;
  }
}

const placing = new Map();

/**
 * Validates and places the signed-in client's order (AddOrder), billed in their
 * account currency. A second submit from the same session while the first is
 * still running gets the first one's result instead of a duplicate order.
 */
function placeOrder(req, t, order) {
  const key = req.sessionID;
  if (placing.has(key)) return placing.get(key);
  const run = (async () => {
    const { account } = await currencies(req);
    const { params } = await validateOrder(t, order, account.code);
    const data = await whmcs.call('AddOrder', { clientid: req.session.clientId, ...params });
    invalidateClient(req.session.clientId);
    if (data.result !== 'success') throw new Error(data.message || t('err.orderFailed'));
    return data;
  })().finally(() => placing.delete(key));
  placing.set(key, run);
  return run;
}

/** Like WHMCS, a placed order continues to its invoice's payment page. */
function afterOrder(req, res, data) {
  req.session.flash = { type: 'ok', key: 'checkout.placed', vars: { order: data.orderid } };
  res.redirect(303, Number(data.invoiceid) > 0 ? `/invoices/${Number(data.invoiceid)}/pay` : '/services');
}

// A standalone transfer uses WHMCS domain ordering, without adding a hosting product.
function requireTransferLogin(req, res, next) {
  if (req.session.clientId) return next();
  // Do not carry POST bodies or authentication codes into a URL.
  const domain = req.method === 'GET' ? queryStr(req.query.domain) : '';
  const target = '/domain-transfer' + (domain ? '?domain=' + encodeURIComponent(domain.slice(0, 253)) : '');
  return res.redirect(302, '/login?next=' + encodeURIComponent(target));
}

async function renderTransfer(req, res, { error = '', status = 200, domain = '' } = {}) {
  const account = (await currency.accountCurrency(req)) || req.displayCurrency;
  const [prices, methods] = await Promise.all([catalog.getTldPrices(account.id), paymentMethods()]);
  const normalized = normalizeDomain(domain);
  const entry = DOMAIN_RE.test(normalized) ? prices[tldOf(normalized)] : null;
  const amount = entry && Number.isFinite(entry.transfer) ? entry.transfer : null;
  const token = randomBytes(32).toString('hex');
  req.session.transferCsrf = token;
  res.set('Cache-Control', 'no-store');
  res.status(status).render('domain-transfer', {
    title: 'Transfer a domain', domain: normalized, amount, methods, error, token,
    account, formattedAmount: amount === null ? null : currency.format(amount, account),
  });
}

router.get('/domain-transfer', requireTransferLogin, async (req, res) => {
  try {
    await renderTransfer(req, res, { domain: queryStr(req.query.domain) });
  } catch (e) {
    res.status(502).render('error', { title: 'Transfer a domain', message: 'Unable to load transfer pricing. Please try again.', back: '/domain-transfer' });
  }
});

router.post('/domain-transfer', requireTransferLogin, async (req, res) => {
  const form = req.body || {};
  const domain = normalizeDomain(form.domain);
  const token = typeof form.csrf === 'string' ? form.csrf : '';
  const expected = req.session.transferCsrf || '';
  if (!/^[a-f0-9]{64}$/.test(token) || !/^[a-f0-9]{64}$/.test(expected) || !timingSafeEqual(Buffer.from(token), Buffer.from(expected))) {
    return res.status(403).render('error', { title: 'Transfer a domain', message: 'This form has expired. Please start again.', back: '/domain-transfer' });
  }
  const rawCode = typeof form.eppcode === 'string' ? form.eppcode.trim() : '';
  const eppcode = rawCode.length <= 100 ? rawCode : '';
  const paymentmethod = cleanStr(form.paymentmethod, 60);
  try {
    const account = (await currency.accountCurrency(req)) || req.displayCurrency;
    const [prices, methods] = await Promise.all([catalog.getTldPrices(account.id), paymentMethods()]);
    const entry = DOMAIN_RE.test(domain) ? prices[tldOf(domain)] : null;
    const amount = entry && Number.isFinite(entry.transfer) ? entry.transfer : null;
    let error = '';
    if (!DOMAIN_RE.test(domain)) error = 'Enter a valid domain name.';
    else if (!eppcode) error = 'Enter the transfer authorization code from your current registrar.';
    else if (amount === null) error = 'A transfer price is not available for this domain. Please contact support.';
    else if (String(form.quotedAmount) !== String(amount) || String(form.quotedCurrency) !== String(account.code)) error = 'The price or billing currency changed. Please review the updated price and enter the authorization code again.';
    else if (!methods.some((m) => m.module === paymentmethod)) error = 'Choose an available payment method.';
    if (error) return renderTransfer(req, res, { domain, error, status: 422 });

    const key = req.sessionID;
    if (placing.has(key)) return res.status(409).render('error', { title: 'Transfer a domain', message: 'An order is already being processed. Please check your invoices before trying again.', back: '/invoices' });
    delete req.session.transferCsrf;
    const promise = whmcs.call('AddOrder', {
      clientid: req.session.clientId, paymentmethod,
      'domain[0]': domain, 'domaintype[0]': 'transfer', 'regperiod[0]': '1', 'eppcode[0]': eppcode,
    });
    placing.set(key, promise);
    let data;
    try { data = await promise; } finally { placing.delete(key); }
    if (data.result !== 'success') throw new Error('ORDER_REJECTED');
    invalidateClient(req.session.clientId);
    return afterOrder(req, res, data);
  } catch (e) {
    // An interrupted AddOrder may still have created an order. Do not automatically retry.
    return res.status(502).render('error', { title: 'Transfer a domain', message: 'We could not confirm your order. Check your invoices or contact support before trying again.', back: '/invoices' });
  }
});

router.get('/store/:group/:product', prefsFromQuery, async (req, res) => {
  try {
    const p = req.session.pendingOrder;
    const resume = p && p.group === req.params.group && p.product === req.params.product
      && Date.now() - Number(p.createdAt) < PENDING_TTL;
    const form = resume ? { ...p.form } : {};
    if (req.query.cycle || !resume) form.billingcycle = req.query.cycle;
    await renderConfigure(req, res, { form });
  } catch (e) {
    res.render('error', { title: 'Order Services', message: `Could not load this plan: ${e.message}`, back: '/store' });
  }
});

router.post('/store/:group/:product', async (req, res) => {
  const t = res.locals.t;
  const form = readForm(req.body);
  const order = { group: req.params.group, product: req.params.product, form };
  try {
    if (!req.session.clientId) {
      const { account } = await currencies(req);
      const { found } = await validateOrder(t, order, account.code);
      req.session.pendingOrder = { group: found.group.slug, product: found.product.slug, form, createdAt: Date.now() };
      const cart = await cartContext(req, order);
      if (cart) ['add_to_cart', 'add_payment_info'].forEach((n) => tracking.queue(req, tracking.cartEvent(n, cart)));
      return res.redirect(303, '/checkout');
    }
    const data = await placeOrder(req, t, order);
    const cart = await cartContext(req, order);
    if (cart) ['add_to_cart', 'add_payment_info', 'begin_checkout'].forEach((n) => tracking.queue(req, tracking.cartEvent(n, cart)));
    afterOrder(req, res, data);
  } catch (e) {
    try {
      await renderConfigure(req, res, { form, error: e.message, status: 422 });
    } catch (err) {
      res.render('error', { title: 'Order Services', message: e.message, back: '/store' });
    }
  }
});

/** The checkout summary for a pending order in the display currency, or null when it can no longer be ordered. */
async function checkoutLocals(req, t, pending) {
  const { account, display, differs } = await currencies(req);
  const [found, methods] = await Promise.all([
    catalog.getProduct(pending.group, pending.product, display.code),
    paymentMethods(),
  ]);
  if (!found) return null;
  const { group, product } = found;
  const f = pending.form || {};
  const cycle = product.pricing.cycles.find((c) => c.id === f.billingcycle);
  if (!cycle) return null;
  const method = methods.find((m) => m.module === f.paymentmethod);
  const domainKey = { register: 'checkout.domainRegister', transfer: 'checkout.domainTransfer', owndomain: 'checkout.domainOwn' }[f.domainoption];
  const subtotal = cycle.price + cycle.setup;
  let promo = null;
  if (f.promocode) {
    try { promo = await validatePromoCode(t, f.promocode); } catch (e) { promo = null; }
  }
  const discount = promoDiscount(promo, subtotal, cycle.setup);
  const promoUnverified = Boolean(promo && promo.unverified);
  return {
    order: {
      group: { slug: group.slug, name: group.name },
      product: { slug: product.slug, name: product.name, kind: product.kind },
      cycle: { id: cycle.id, label: cycle.label, price: cycle.price, setup: cycle.setup },
      prefix: product.pricing.prefix,
      code: product.pricing.code,
      domainLine: product.kind === 'hosting' && f.domain && domainKey ? t(domainKey, { domain: f.domain }) : null,
      hostname: product.kind === 'server' && f.hostname ? f.hostname : null,
      paymentmethod: { module: f.paymentmethod, name: method ? String(method.displayname || method.module).split('|')[0].trim() : f.paymentmethod },
      promocode: f.promocode || '',
      promoUnverified,
      discount: discount.amount > 0 ? discount : null,
      total: Math.max(0, subtotal - discount.amount),
      editUrl: `/store/${encodeURIComponent(group.slug)}/${encodeURIComponent(product.slug)}?cycle=${cycle.id}`,
    },
    billedNote: req.session.clientId && differs ? t('checkout.billedIn', { code: account.code }) : null,
  };
}

async function renderCheckout(req, res, pending, error = null, status = 200) {
  const t = res.locals.t;
  const locals = await checkoutLocals(req, t, pending);
  if (!locals) {
    delete req.session.pendingOrder;
    req.session.flash = { type: 'err', key: 'checkout.gone' };
    return res.redirect(303, '/store');
  }
  res.status(status).render('checkout', {
    title: 'Checkout', loggedIn: Boolean(req.session.clientId), error, next: '/checkout',
    contactFields: req.session.clientId && registrationOrder(pending) ? await missingRegistrarContact(req) : [], ...locals,
  });
}

router.get('/checkout', async (req, res) => {
  const pending = pendingOrder(req);
  if (!pending) return res.redirect('/store');
  try {
    if (!pending.tracked) {
      pending.tracked = true;
      const cart = await cartContext(req, { group: pending.group, product: pending.product, form: pending.form || {} });
      if (cart) ['view_cart', 'begin_checkout'].forEach((n) => tracking.queue(req, tracking.cartEvent(n, cart)));
    }
    await renderCheckout(req, res, pending);
  } catch (e) {
    res.render('error', { title: 'Checkout', message: res.locals.t('checkout.loadFail'), back: '/store' });
  }
});

/**
 * Checks a promo code only. Nothing is ordered here: the code is applied when the
 * customer submits the order form, so the order is processed by the checkout button alone.
 */
router.post('/store/promo-code', async (req, res) => {
  const t = res.locals.t;
  const code = cleanStr(String((req.body || {}).promocode || ''), 50);
  if (!code) return res.status(400).json({ ok: false, error: t('err.badRequest') });
  try {
    const promo = await validatePromoCode(t, code);
    return res.json({ ok: true, ...promo });
  } catch (e) {
    console.warn('[store] promo check failed:', e.code || e.message);
    return res.status(422).json({ ok: false, error: t('err.promoInvalid') });
  }
});

router.post('/checkout', async (req, res) => {
  if (!req.session.clientId) return res.redirect(303, '/login?next=/checkout');
  const pending = pendingOrder(req);
  if (!pending) return res.redirect(303, '/store');
  const t = res.locals.t;
  try {
    if (registrationOrder(pending)) {
      let missing = await missingRegistrarContact(req);
      if (missing.length && req.body?.contact_action === 'save') {
        const updates = {};
        for (const field of missing) {
          const value = cleanStr(req.body[field.name], 255);
          if (value) updates[field.name] = value;
        }
        if (Object.keys(updates).length) {
          const updated = await whmcs.call('UpdateClient', { clientid: req.session.clientId, ...updates });
          if (updated.result !== 'success') throw new Error(updated.message || 'Could not save contact details.');
          invalidateClient(req.session.clientId);
        }
        missing = await missingRegistrarContact(req);
      }
      if (missing.length) return renderCheckout(req, res, pending, 'Complete the required registration contact details to continue.', 422);
    }
    const data = await placeOrder(req, t, pending);
    delete req.session.pendingOrder;
    afterOrder(req, res, data);
  } catch (e) {
    try {
      await renderCheckout(req, res, pending, e.message, 422);
    } catch (err) {
      res.render('error', { title: 'Checkout', message: e.message, back: '/store' });
    }
  }
});

router.registrationOrder = registrationOrder;
router.missingRegistrarContact = missingRegistrarContact;
router.registrarContactStatus = registrarContactStatus;
module.exports = router;
