'use strict';

jest.mock('axios', () => ({ post: jest.fn(), get: jest.fn() }));
jest.mock('../../src/lib/google-tokens', () => ({
  get: jest.fn(),
  set: jest.fn(),
  del: jest.fn(),
  tools: jest.fn(),
}));

const fs = require('fs');
const path = require('path');
const ejs = require('ejs');
const axios = require('axios');
const gtokens = require('../../src/lib/google-tokens');
const { cached } = require('../../src/lib/cache');
const googleRouter = require('../../src/routes/google');
const en = require('../../src/i18n/en');

const VIEWS = path.join(__dirname, '../../views');
const t = (k) => en[k] || k;
const icon = () => '<i></i>';
const brandMark = () => '';
const payLogo = () => '';

const base = {
  t, T: (s) => s, lang: 'en', googleClientId: 'test-client', icon, brandMark, next: '',
  langs: [{ code: 'en', label: 'English', short: 'EN' }, { code: 'bn', label: 'বাংলা', short: 'বাং' }],
  title: 'Test', ti: 'Test', session: null, publicPage: true, mock: false, flash: null,
  currencies: [{ code: 'BDT', prefix: '৳' }], displayCurrency: { code: 'BDT', prefix: '৳' },
  accountCurrency: { code: 'BDT' }, tracking: null, currentPath: '/', error: null,
  connected: [], updatedOn: '2026-12-14',
};

async function render(file, locals) {
  return ejs.renderFile(path.join(VIEWS, file), { ...base, ...locals }, {});
}

function disconnectHandler() {
  for (const layer of googleRouter.stack) {
    if (layer.route && layer.route.path === '/disconnect/:tool' && layer.route.methods.post) {
      const stack = layer.route.stack;
      return stack[stack.length - 1].handle;
    }
  }
  throw new Error('POST disconnect route not found');
}

function mockRes() {
  const res = {};
  res.redirect = jest.fn(() => res);
  res.status = jest.fn(() => res);
  res.render = jest.fn(() => res);
  return res;
}

describe('public privacy policy', () => {
  test('/privacy is public and explains the Google connections', async () => {
    const html = await render('privacy.ejs', { publicPage: true });
    expect(html).toContain('id="google"');
    expect(html).toContain('https://www.googleapis.com/auth/analytics.readonly');
    expect(html).toContain('https://www.googleapis.com/auth/webmasters.readonly');
    expect(html).toContain('Google API Services User Data Policy');
    expect(html).toContain('Limited Use');
    expect(html).toContain('href="/google/tools"');
    expect(html).toContain('mailto:info@snbdhost.com');
    expect(html).not.toContain('127.0.0.1');
  });

  test('login footer links to the portal policy, not an internal WHMCS address', async () => {
    const html = await render('login.ejs', { session: null, publicPage: false, next: '' });
    expect(html).toContain('class="auth-foot"');
    expect(html).toContain('href="/privacy"');
    expect(html).not.toContain('127.0.0.1');
    expect(html).not.toContain('privacypolicy.php');
  });

  test('footer partial links to the policy in all three layouts and no longer reads privacyUrl', () => {
    const footerSrc = fs.readFileSync(path.join(VIEWS, '_foot.ejs'), 'utf8');
    expect(footerSrc.match(/href="\/privacy"/g).length).toBe(3);
    expect(footerSrc).not.toContain('privacyUrl');
  });

  test('Google connections page links to the policy section and lists what is accessed', async () => {
    const html = await render('google-tools.ejs', { connected: [], publicPage: false, session: { clientId: 1, clientName: 'Demo', clientEmail: 'demo@example.com', clientPicture: null, twoFactor: false } });
    expect(html).toContain('href="/privacy#google"');
    expect(html).toContain('class="gc-access"');
    expect(html).toContain(en['gt.accessRead']);
    expect(html).not.toContain('privacypolicy.php');
  });
});

describe('disconnect a Google tool', () => {
  beforeEach(() => jest.clearAllMocks());

  const CSRF = 'a'.repeat(64);
  const req = (tool, clientId = 'c1', opts = {}) => ({
    method: 'POST',
    session: { clientId, googleCsrf: 'sessionCsrf' in opts ? opts.sessionCsrf : CSRF },
    params: { tool },
    body: (('csrf' in opts) ? opts.csrf : CSRF) === null ? {} : { _csrf: ('csrf' in opts) ? opts.csrf : CSRF },
  });
  const routeHandler = (method, routePath) => {
    for (const layer of googleRouter.stack) {
      if (layer.route && layer.route.path === routePath && layer.route.methods[method]) {
        const stack = layer.route.stack;
        return stack[stack.length - 1].handle;
      }
    }
    throw new Error(`${method} ${routePath} not found`);
  };

  test('rejects an unknown tool without touching stored tokens', async () => {
    const res = mockRes();
    await disconnectHandler()(req('gmail'), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(gtokens.del).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('last connected tool: deletes tokens, revokes the grant at Google, and redirects', async () => {
    gtokens.get.mockReturnValue({ analytics: { access_token: 'AT', refresh_token: 'RT' } });
    gtokens.tools.mockReturnValue([]);
    axios.post.mockResolvedValue({ data: {} });
    const res = mockRes();
    await disconnectHandler()(req('analytics'), res);

    expect(gtokens.del).toHaveBeenCalledWith('c1', 'analytics');
    expect(axios.post).toHaveBeenCalledTimes(1);
    const [url, body] = axios.post.mock.calls[0];
    expect(url).toBe('https://oauth2.googleapis.com/revoke');
    expect(String(body)).toContain('token=RT');
    expect(res.redirect).toHaveBeenCalledWith('/google/tools');
  });

  test('another tool still connected: deletes only this tool and does not revoke the shared grant', async () => {
    gtokens.get.mockReturnValue({ analytics: { access_token: 'AT', refresh_token: 'RT' }, searchconsole: { access_token: 'X' } });
    gtokens.tools.mockReturnValue(['searchconsole']);
    const res = mockRes();
    await disconnectHandler()(req('analytics'), res);

    expect(gtokens.del).toHaveBeenCalledWith('c1', 'analytics');
    expect(axios.post).not.toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith('/google/tools');
  });

  test('a failed revoke at Google does not block disconnecting', async () => {
    gtokens.get.mockReturnValue({ searchconsole: { access_token: 'AT', refresh_token: 'RT' } });
    gtokens.tools.mockReturnValue([]);
    axios.post.mockRejectedValue(new Error('network down'));
    const res = mockRes();
    await disconnectHandler()(req('searchconsole'), res);

    expect(gtokens.del).toHaveBeenCalledWith('c1', 'searchconsole');
    expect(res.redirect).toHaveBeenCalledWith('/google/tools');
  });

  test('GET no longer changes state: it only redirects to the tools page', () => {
    const res = mockRes();
    routeHandler('get', '/disconnect/:tool')({ method: 'GET', session: { clientId: 'c1' }, params: { tool: 'analytics' }, query: {} }, res);
    expect(res.redirect).toHaveBeenCalledWith('/google/tools');
    expect(gtokens.del).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('POST without a CSRF token is rejected and changes nothing', async () => {
    gtokens.get.mockReturnValue({ analytics: { access_token: 'AT', refresh_token: 'RT' } });
    const res = mockRes();
    await disconnectHandler()(req('analytics', 'c1', { csrf: null }), res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(gtokens.del).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('POST with a wrong CSRF token is rejected', async () => {
    const res = mockRes();
    await disconnectHandler()(req('analytics', 'c1', { csrf: 'b'.repeat(64) }), res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(gtokens.del).not.toHaveBeenCalled();
  });

  test('POST when the session has no token yet is rejected', async () => {
    const res = mockRes();
    await disconnectHandler()(req('analytics', 'c1', { sessionCsrf: undefined }), res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(gtokens.del).not.toHaveBeenCalled();
  });

  test('the disconnect form posts the session token and no link triggers a state change', async () => {
    const html = await render('google-tools.ejs', {
      connected: ['analytics'], csrfToken: 'tok123',
      session: { clientId: 1, clientName: 'Demo', clientEmail: 'demo@example.com', clientPicture: null, twoFactor: false },
      publicPage: false,
    });
    expect(html).toContain('<form method="post" action="/google/disconnect/analytics"');
    expect(html).toContain('name="_csrf" value="tok123"');
    expect(html).not.toContain('href="/google/disconnect/');
  });

  test('clears cached Search Console responses for this account only', async () => {
    const loader = jest.fn(async () => 'fresh');
    await cached('sc:data:c1:site:7:date', 60000, async () => 'stale');
    await cached('sc:data:c2:site:7:date', 60000, async () => 'other-account');
    gtokens.get.mockReturnValue({ searchconsole: { access_token: 'AT' } });
    gtokens.tools.mockReturnValue([]);
    await disconnectHandler()(req('searchconsole', 'c1'), mockRes());

    expect(await cached('sc:data:c1:site:7:date', 60000, loader)).toBe('fresh');
    expect(loader).toHaveBeenCalledTimes(1);
    expect(await cached('sc:data:c2:site:7:date', 60000, loader)).toBe('other-account');
    expect(loader).toHaveBeenCalledTimes(1);
  });

  test('clears the cached Search Console site list for this account and keeps other accounts', async () => {
    await cached('sc:sites:c1', 60000, async () => 'stale-sites');
    await cached('sc:sites:c2', 60000, async () => 'other-sites');
    gtokens.get.mockReturnValue({ searchconsole: { access_token: 'AT' } });
    gtokens.tools.mockReturnValue([]);
    await disconnectHandler()(req('searchconsole', 'c1'), mockRes());

    expect(await cached('sc:sites:c1', 60000, async () => 'fresh-sites')).toBe('fresh-sites');
    expect(await cached('sc:sites:c2', 60000, async () => 'unused')).toBe('other-sites');
  });
});
