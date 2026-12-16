const fs = require('fs');
const path = require('path');
const ejs = require('ejs');
const en = require('../../src/i18n/en');
const bn = require('../../src/i18n/bn');

const VIEWS = path.join(__dirname, '../../views');

const icon = () => '<i></i>';
const t = (k, v) => {
  const d = {
    'auth.forgotTitle': 'Forgot password',
    'auth.forgotSub': 'Reset your password through WHMCS.',
    'auth.enterEmail': 'Enter a valid email address.',
    'auth.forgot': 'Forgot password?',
    'auth.loginBtn': 'Log in',
    'prof.email': 'Email',
    'pw.reset.title': 'Reset your password',
    'pw.reset.sub': 'Choose a new password for your account.',
    'pw.reset.send': 'Send reset link',
    'pw.reset.newPassword': 'New password',
    'pw.reset.confirm': 'Confirm new password',
    'pw.reset.reset': 'Reset password',
    'sec.twoFactor': 'Two-factor authentication',
    'sec.twoFactorEnabled': 'Enabled',
    'sec.twoFactorDisabled': 'Not enabled',
    'sec.tfSetup': 'Set up two-factor',
    'sec.tfRemove': 'Remove two-factor',
    'sec.twoFactorDesc': 'Add a one-time code from an authenticator app.',
    'tf.setupTitle': 'Set up two-factor authentication',
    'tf.verifyTitle': 'Two-factor verification',
    'tf.removeTitle': 'Remove two-factor authentication',
    'tf.backupTitle': 'Save your backup codes',
    'sec.forgotTitle': 'Forgot your password?',
    'sec.forgotSub': 'Send yourself a secure reset link through WHMCS.',
    'sec.forgotCta': 'Reset password',
    'auth.showPassword': 'Show password',
    'auth.hidePassword': 'Hide password',
    'sec.save': 'Change password',
    'common.saveChanges': 'Save changes',
  };
  let s = d[k] || k;
  if (v) s = s.replace(/\{(\w+)\}/g, (m, key) => String(v[key] === undefined ? m : v[key]));
  return s;
};

const baseLocals = {
  t, T: (s) => s, lang: 'en', googleClientId: 'test-client',
  langs: [{ code: 'en', label: 'English', short: 'EN' }, { code: 'bn', label: 'বাংলা', short: 'বাং' }],
  ti: 'Forgot password', title: 'Forgot password',
  session: { clientId: 1, clientName: 'Demo User', clientEmail: 'demo@example.com', clientPicture: null, twoFactor: false },
  customer: { firstname: 'Demo', lastname: 'User', email: 'demo@example.com' },
  updated: false, error: null, sent: null, done: null, token: 'abcd1234',
  twoFactor: false, twoFactorUrl: 'https://example.com/clientarea.php?action=twofactor',
  icon, currentPath: '/forgot-password', tracking: null, flash: null, mock: false,
  currencies: [{ code: 'BDT', prefix: '৳' }],
  displayCurrency: { code: 'BDT', prefix: '৳' },
  accountCurrency: { code: 'BDT' },
};

async function render(file, locals) {
  try {
    return await ejs.renderFile(path.join(VIEWS, file), locals, {});
  } catch (err) {
    err.message = `${file}: ${err.message}`;
    throw err;
  }
}

describe('new views compile and render', () => {
  test('keeps Inter for Latin UI while using Noto Sans Bengali for Bengali glyphs', () => {
    const head = fs.readFileSync(path.join(VIEWS, '_head.ejs'), 'utf8');
    const css = fs.readFileSync(path.join(VIEWS, '../public/css/app.css'), 'utf8');
    const theme = fs.readFileSync(path.join(VIEWS, '../public/css/theme.css'), 'utf8');
    const authReference = fs.readFileSync(path.join(VIEWS, '../public/css/auth-reference.css'), 'utf8');
    expect(head).toContain('family=Noto+Sans+Bengali:wght@400;500;600;700');
    expect(css).toContain('body.lang-bn{--sans:"Inter","Noto Sans Bengali"');
    expect(css).not.toContain('body.lang-bn{--sans:"Noto Sans Bengali"');
    expect(css).toContain('body.lang-bn .welcome-block h2,body.lang-bn .section-header h2,body.lang-bn .search-kpi strong{font-family:var(--sans)');
    expect(theme).toContain('body.lang-bn .authwrap .login-head h1,body.lang-bn .authwrap .auth > h1{font-family:var(--sans)');
    expect(authReference).toContain('body.lang-bn .auth-reference .login-head h1,body.lang-bn .auth-reference .auth > h1{font-family:var(--sans)');
  });

  test('configure billing switcher keeps plan price and summary in sync', async () => {
    const html = await render('store-configure.ejs', {
      ...baseLocals,
      group: { slug: 'vps', name: 'VPS' },
      product: {
        name: 'VPS 1', kind: 'server', pricing: {
          prefix: '$', code: 'USD', cycles: [
            { id: 'monthly', label: 'Monthly', price: 10, perMonth: 10, setup: 0 },
            { id: 'annually', label: 'Annually', price: 100, perMonth: 8.3333, setup: 5 },
          ],
        },
        features: [],
      },
      form: { billingcycle: 'monthly', paymentmethod: 'stripe' }, paymethods: [],
      tlds: {}, billing: null, promoData: null,
      brandMark: () => '', brandText: (s) => s, money: (n, p) => `${p}${Number(n).toFixed(2)}`,
      st: (s) => s,
    });
    expect(html).toContain('id="plan-price-big"');
    expect(html).toContain('data-per-month="8.3333"');
    expect(html).toContain("$('plan-price-big').textContent = fmt(price)");
    expect(html).toContain("$('plan-price-note').textContent = fill(I18N.perMonth");
    expect(html).toContain('totalEl.textContent = fmt(total)');
  });

  test.each([
    ['English', en, 'Google connections are in beta', 'Google may show a warning during setup.', 'Privacy Policy', '.'],
    ['Bangla', bn, 'গুগল সংযোগ সুবিধাটি বিটা পর্যায়ে রয়েছে', 'Google একটি সতর্কবার্তা দেখাতে পারে।', 'গোপনীয়তা নীতি', 'অনুযায়ী পরিচালনা করি।'],
  ])('Google connections page shows the localized beta notice and real privacy link (%s)', async (_language, strings, title, warning, policy, suffix) => {
    const html = await render('google-tools.ejs', {
      ...baseLocals,
      t: (key) => strings[key] || key,
      connected: [],
    });
    expect(html).toContain('class="gc-notice"');
    expect(html).toContain(title);
    expect(html).toContain(warning);
    expect(html).toContain(`<a href="/privacy#google">${policy}</a>`);
    expect(html).toContain(suffix);
    const notice = html.match(/<aside class="gc-notice"[\s\S]*?<\/aside>/)?.[0] || '';
    expect(notice).not.toContain('href="/store"');
  });

  test('forgot-password.ejs compiles and renders', async () => {
    const html = await render('forgot-password.ejs', baseLocals);
    expect(html).toContain('Forgot password');
    expect(html).toContain('name="email"');
  });

  test('reset-password.ejs compiles and renders with token', async () => {
    const html = await render('reset-password.ejs', baseLocals);
    expect(html).toContain('Reset your password');
    expect(html).toContain('name="token"');
    expect(html).toContain('value="abcd1234"');
  });

  test('security.ejs shows native set-up action when 2FA is off', async () => {
    const html = await render('security.ejs', { ...baseLocals, twoFactor: false, backupCodesLeft: 0, tfNotice: null });
    expect(html).toContain('Two-factor authentication');
    expect(html).toContain('id="tfSetupOpen"');
    expect(html).not.toContain('/security/2fa/disable');
    expect(html).not.toContain('action=twofactor');
    expect(html).toContain('/forgot-password');
    expect(html).toContain("fetchJson('/api/2fa/setup', {})");
  });

  test('security.ejs shows remove action and backup count when 2FA is on', async () => {
    const html = await render('security.ejs', { ...baseLocals, twoFactor: true, backupCodesLeft: 7, tfNotice: 'on' });
    expect(html).toContain('id="tfRemoveOpen"');
    expect(html).not.toContain('id="tfSetupOpen"');
    expect(html).toContain('<b id="tfBackupCount">7</b>');
  });

  test('2FA setup, backup, disable and login challenge views render', async () => {
    const setup = await render('twofactor-setup.ejs', { ...baseLocals, error: null, qr: 'data:image/png;base64,AA', secret: 'JBSW Y3DP' });
    expect(setup).toContain('action="/security/2fa/setup"');
    expect(setup).toContain('data:image/png;base64,AA');
    const backup = await render('twofactor-backup.ejs', { ...baseLocals, codes: ['abcd-efgh', 'jkmn-pqrs'] });
    expect(backup).toContain('abcd-efgh');
    expect(backup).toContain('/security?tf=on');
    const disable = await render('twofactor-disable.ejs', { ...baseLocals, error: null });
    expect(disable).toContain('action="/security/2fa/disable"');
    const verify = await render('twofactor-verify.ejs', { ...baseLocals, error: 'bad' });
    expect(verify).toContain('action="/login/2fa"');
    expect(verify).toContain('bad');
  });

  test('login.ejs compiles with forgot link and two-panel layout', async () => {
    const html = await render('login.ejs', { ...baseLocals, ti: 'Log in', title: 'Log in', googleClientId: 'x', next: '', session: {} });
    expect(html).toContain('/forgot-password');
    expect(html).toContain('class="authwrap auth-reference"');
    expect(html).toContain('/css/auth-reference.css');
    expect(html).toContain('auth-inner');
    expect(html).toContain('auth-side');
    expect(html).not.toContain('youtube-nocookie.com');
  });

  test('signup uses the same reference shell', async () => {
    const html = await render('register.ejs', { ...baseLocals, title: 'Create account', next: '', session: {} });
    expect(html).toContain('class=\"authwrap auth-reference\"');
    expect(html).toContain('/css/auth-reference.css');
    expect(html).toContain('action=\"/register\"');
  });

  test.each(['login.ejs', 'register.ejs'])('%s places Google before the email option', async (file) => {
    const html = await render(file, { ...baseLocals, session: {}, next: '', error: null });
    expect(html.indexOf('id="google-wrap"')).toBeLessThan(html.indexOf('class="auth-email-option"'));
    expect(html).toContain('class="login-or"');
    expect(html).toContain('Math.floor(slot.clientWidth)');
  });

  test('no video on any auth screen', async () => {
    const html = await render('forgot-password.ejs', { ...baseLocals, session: {} });
    expect(html).toContain('class="authwrap"');
    expect(html).not.toContain('authwrap-video');
    expect(html).not.toContain('youtube-nocookie.com');
  });
});
