'use strict';

const path = require('path');
const ejs = require('ejs');
const en = require('../../src/i18n/en');
const landingRouter = require('../../src/routes/landing');

const VIEWS = path.join(__dirname, '../../views');
const icon = () => '<i></i>';
const t = (k) => en[k] || k;
const brandMark = () => '';
const payLogo = () => '';

const base = {
  t, T: (s) => s, lang: 'en', googleClientId: 'test-client', icon, brandMark, payLogo, next: '',
  langs: [{ code: 'en', label: 'English', short: 'EN' }, { code: 'bn', label: 'বাংলা', short: 'বাং' }],
  title: 'SNBD HOST Client Portal', ti: 'SNBD HOST Client Portal', session: null, publicPage: true,
  mock: false, flash: null, currencies: [{ code: 'BDT', prefix: '৳' }], displayCurrency: { code: 'BDT', prefix: '৳' },
  accountCurrency: { code: 'BDT' }, tracking: null, currentPath: '/', error: null,
};

async function renderLanding(locals = {}) {
  return ejs.renderFile(path.join(VIEWS, 'landing.ejs'), { ...base, ...locals }, {});
}

function handler(method, routePath) {
  for (const layer of landingRouter.stack) {
    if (layer.route && layer.route.path === routePath && layer.route.methods[method]) {
      const stack = layer.route.stack;
      return stack[stack.length - 1].handle;
    }
  }
  throw new Error(`${method} ${routePath} not found`);
}

describe('public portal homepage content', () => {
  test('has one h1 and states what the portal is for', async () => {
    const html = await renderLanding();
    expect(html.match(/<h1[\s>]/g).length).toBe(1);
    expect(html).toContain(en['landing.title']);
    expect(html).toContain('SNBD HOST services, domains, invoices and support tickets');
  });

  test('links to sign in (kept at /login), create account, Privacy Policy and Terms of Service', async () => {
    const html = await renderLanding();
    expect(html).toContain('href="/login"');
    expect(html).toContain('href="/register"');
    expect(html).toContain('href="/privacy"');
    expect(html).toContain('href="/terms"');
  });

  test('describes the optional read-only Google reports with the confirmed data-use statements', async () => {
    const html = await renderLanding();
    expect(html).toContain('Google Analytics: daily sessions and page views for the last 7 days.');
    expect(html).toContain('Google Search Console: search clicks, impressions, click-through rate and average position');
    expect(html).toContain('These connections are read-only.');
    expect(html).toContain('is not sold and is not used for advertising');
    expect(html).toContain('Connecting is optional');
  });

  test('makes no unsupported claims: no certifications, uptime guarantees or invented legal terms', async () => {
    const html = await renderLanding();
    for (const bad of ['SOC 2', 'ISO 27001', 'GDPR compliant', '99.9', 'guarantee', 'HIPAA']) {
      expect(html).not.toContain(bad);
    }
  });

  test('does not link to login-only pages such as the knowledge base', async () => {
    const html = await renderLanding();
    expect(html).not.toContain('href="/kb"');
    expect(html).not.toContain('href="/dashboard"');
  });

  test('has a skip link, labelled sections and a support contact', async () => {
    const html = await renderLanding();
    expect(html).toContain('href="#main"');
    expect(html).toContain('aria-labelledby="google-title"');
    expect(html).toContain('href="mailto:info@snbdhost.com"');
  });
});

describe('public homepage routes', () => {
  test('signed-out GET / renders the landing page as a public page', () => {
    const res = { render: jest.fn() };
    const next = jest.fn();
    handler('get', '/')({ session: {} }, res, next);
    expect(res.render).toHaveBeenCalledWith('landing', expect.objectContaining({ publicPage: true }));
    expect(next).not.toHaveBeenCalled();
  });

  test('signed-in GET / passes through to the dashboard handler', () => {
    const res = { render: jest.fn() };
    const next = jest.fn();
    handler('get', '/')({ session: { clientId: 7 } }, res, next);
    expect(next).toHaveBeenCalled();
    expect(res.render).not.toHaveBeenCalled();
  });

  test('GET /terms redirects to the existing public Terms of Service', () => {
    const res = { redirect: jest.fn() };
    handler('get', '/terms')({}, res);
    expect(res.redirect).toHaveBeenCalledWith(302, 'https://snbdhost.com/terms');
    expect(landingRouter.TERMS_URL).toBe('https://snbdhost.com/terms');
  });
});
