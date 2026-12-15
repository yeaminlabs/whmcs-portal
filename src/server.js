'use strict';

const express = require('express');
const session = require('express-session');
const SqliteStore = require('./lib/sqlite-session-store');
const helmet = require('helmet');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');

const config = require('./config');
const { icon } = require('./lib/icons');
const whmcs = require('./lib/whmcs');
const currency = require('./lib/currency');
const { applyPrefs } = require('./lib/prefs');
const { payLogo } = require('./lib/paylogos');
const brandmarks = require('./lib/brandmarks');
const { warmup } = require('./lib/warmup');
const { LANGS, isLang, translator, dateFormatter } = require('./lib/i18n');

function readCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch (e) { /* ignore malformed cookie */ }
    }
  }
  return out;
}

function money(n, prefix = '') {
  const v = Number(n);
  return prefix + (Number.isFinite(v) ? v : 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

const app = express();

app.set('trust proxy', 'loopback');
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));

const SLOW_MS = 1500;

app.use((req, res, next) => {
  const stats = whmcs.newStats();
  const start = performance.now();
  const writeHead = res.writeHead;
  res.writeHead = function writeHeadWithTiming(...args) {
    if (!res.headersSent && /^text\/html/i.test(String(res.getHeader('Content-Type') || ''))) {
      const appMs = (performance.now() - start).toFixed(1);
      res.setHeader('Server-Timing', `whmcs;dur=${whmcs.whmcsMs(stats).toFixed(1)};desc="${stats.calls} calls", app;dur=${appMs}`);
    }
    return writeHead.apply(this, args);
  };
  res.on('finish', () => {
    const ms = performance.now() - start;
    if (ms > SLOW_MS) {
      const urlPath = String(req.originalUrl || req.url).split('?')[0];
      console.log(`[perf] ${req.method} ${urlPath} ${Math.round(ms)}ms (whmcs ${stats.calls} calls ${Math.round(whmcs.whmcsMs(stats))}ms)`);
    }
  });
  whmcs.requestStats.run(stats, next);
});

app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
}));
app.use(morgan('tiny'));
app.use(require('./routes/pay').stripeWebhook);
app.use(express.urlencoded({ extended: false }));
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));
// anime.js (auth page motion) is served from the installed npm package, so the
// browser build always matches the version pinned in package.json.
app.use('/vendor/animejs', express.static(path.join(__dirname, '..', 'node_modules', 'animejs', 'dist', 'bundles'), { maxAge: '7d' }));
// xterm.js (OpenClaw live terminal) served from the installed npm package for the same reason.
app.use('/vendor/xterm', express.static(path.join(__dirname, '..', 'node_modules', '@xterm', 'xterm', 'css'), { maxAge: '7d' }));
app.use('/vendor/xterm', express.static(path.join(__dirname, '..', 'node_modules', '@xterm', 'xterm', 'lib'), { maxAge: '7d' }));
app.use('/vendor/xterm', express.static(path.join(__dirname, '..', 'node_modules', '@xterm', 'addon-fit', 'lib'), { maxAge: '7d' }));

// The legacy EJS portal is the canonical client area. Keep the separately built
// Astryx client available for development, but send its public shell back to
// the real WHMCS-backed dashboard so every customer page stays on one route set.
const reactDist = path.join(__dirname, '..', 'client', 'dist');
const reactIndex = path.join(reactDist, 'index.html');
if (fs.existsSync(reactIndex)) {
  app.get(['/app', '/app/'], (req, res) => res.redirect(302, '/dashboard'));
  app.get('/app/*', (req, res) => res.redirect(302, '/dashboard'));
  app.use('/app', express.static(reactDist));
}

app.use(session({
  store: new SqliteStore(),
  secret: config.sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: 'auto', maxAge: 1000 * 60 * 60 * 8 },
}));

app.use(rateLimit({ windowMs: 60 * 1000, max: 120 }));

app.use(require('./lib/tracking').middleware);

// Public crawler policy must be available before the login-only portal routes.
app.use('/', require('./routes/robots'));

app.use((req, res, next) => {
  res.locals.session = req.session;
  res.locals.mock = config.useMock;
  res.locals.icon = icon;
  res.locals.payLogo = payLogo;
  res.locals.n8nMark = brandmarks.n8nMark;
  res.locals.brandMark = brandmarks.brandMark;
  res.locals.bdixLogo = brandmarks.bdixLogo;
  res.locals.bdixFlag = brandmarks.bdixFlag;
  res.locals.flagMark = brandmarks.flagMark;
  res.locals.brandTile = brandmarks.brandTile;
  res.locals.brandText = brandmarks.brandText;
  res.locals.usNetworks = brandmarks.usNetworks;
  res.locals.money = money;
  res.locals.googleClientId = config.googleClientId;
  next();
});

app.use(async (req, res, next) => {
  try {
    const cookies = readCookies(req);
    const lang = isLang(cookies.lang) ? cookies.lang : 'en';
    const list = await currency.listCurrencies();
    const account = await currency.accountCurrency(req);
    const display = list.find((c) => c.code === cookies.cur)
      || (account && list.find((c) => c.code === account.code))
      || list[0];
    const t = translator(lang);
    const tOr = (prefix) => (s) => {
      const k = prefix + s;
      const v = t(k);
      return v === k ? s : v;
    };
    Object.assign(res.locals, {
      lang, langs: LANGS, t, fmtDate: dateFormatter(lang), st: tOr('status.'), T: tOr('title.'),
      currencies: list, displayCurrency: display, accountCurrency: account,
      ...currency.helpers(list, display, account), currentPath: req.originalUrl,
      flash: req.session.flash || null,
    });
    req.displayCurrency = display;
    if (req.session.flash && req.method === 'GET') delete req.session.flash;
    next();
  } catch (e) {
    next(e);
  }
});

app.post('/prefs', async (req, res) => {
  const back = typeof req.body.back === 'string' && /^\/(?![\/\\])/.test(req.body.back) ? req.body.back : '/';
  try {
    await applyPrefs(req, res, { lang: req.body.lang, cur: req.body.cur }, { switchAccount: true });
  } catch (e) {
    console.warn('[prefs]', e.message);
  }
  res.redirect(303, back);
});

app.use('/', require('./routes/auth'));
// Public policy page: mounted before portal.js, which applies requireLogin to everything after it.
app.use('/', require('./routes/landing'));
app.use('/', require('./routes/legal'));
// Signed internal endpoint for WHMCS client-closure purges (no session; HMAC-protected).
app.use('/', require('./routes/internal-google'));
app.use('/', require('./routes/store'));
app.use('/', require('./routes/services'));
app.use('/', require('./routes/pay').router);
app.use('/api/react', require('./routes/react-api'));
app.use('/', require('./routes/downloads'));
app.use('/', require('./routes/affiliates'));
app.use('/', require('./routes/twofactor'));
app.use('/', require('./routes/portal'));
app.use('/', require('./routes/uptime'));
app.use('/', require('./routes/dns-lookup'));
app.use('/google', require('./routes/google'));

app.use((req, res) => {
  res.status(404).render('error', { title: 'Not found', message: 'Page not found.', back: '/' });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('[portal]', err.message);
  res.status(500).render('error', { title: 'Error', message: 'Something went wrong.', back: '/' });
});

app.listen(config.port, () => {
  console.log(`WHMCS portal listening on http://localhost:${config.port} (mock=${config.useMock})`);
  warmup().catch((e) => console.warn('[warmup]', e.message));
  if (!config.useMock && !require('./lib/google-tokens').isEncryptionEnabled()) {
    console.warn('[google] GOOGLE_TOKEN_KEY is not set: Google OAuth tokens are stored unencrypted. Set it before production launch.');
  }
  try {
    const uptime = require('./lib/uptime');
    const checker = require('./lib/uptime-checker');
    const mailer = require('./lib/mailer');
    const whmcsForUptime = require('./lib/whmcs');
    uptime.init();
    const tick = async () => {
      try {
        const due = uptime.dueMonitors(Date.now());
        // limit concurrency to 5
        const queue = due.slice();
        const workers = Array.from({ length: Math.min(5, queue.length) }, async () => {
          while (queue.length) {
            const m = queue.shift();
            if (!m) break;
            try {
              const r = await checker.probe(m.url, 10000);
              const { alert, monitor } = uptime.recordCheckDetectFlip(m.id, r);
              if (alert && monitor) {
                // look up client email from WHMCS for the alert
                const clientData = await whmcsForUptime.call('GetClientsDetails', { clientid: monitor.client_id }).catch(() => null);
                const clientEmail = clientData && clientData.client && clientData.client.email;
                if (clientEmail) {
                  const isDown = r.status === 'down';
                  const subject = isDown
                    ? `[SNBD HOST] Alert: ${monitor.name} is DOWN`
                    : `[SNBD HOST] Recovered: ${monitor.name} is back UP`;
                  const text = isDown
                    ? `Your monitored URL is not responding.\n\nMonitor: ${monitor.name}\nURL: ${monitor.url}\nError: ${r.error || `HTTP ${r.code}`}\n\nWe will keep checking every ${monitor.interval_sec}s and notify you when it recovers.\n\n— SNBD HOST Uptime Monitor`
                    : `Your monitored URL has recovered.\n\nMonitor: ${monitor.name}\nURL: ${monitor.url}\nResponse time: ${r.ms}ms\n\n— SNBD HOST Uptime Monitor`;
                  mailer.sendMail({ to: clientEmail, subject, text }).then((sent) => {
                    if (sent) uptime.markAlertSent(monitor.id);
                  }).catch((e) => console.warn('[uptime alert]', e.message));
                }
              }
            } catch (e) { /* ignore */ }
          }
        });
        await Promise.all(workers);
      } catch (e) { console.warn('[uptime]', e.message); }
    };
    tick();
    setInterval(tick, 60 * 1000);
  } catch (e) { console.warn('[uptime init]', e.message); }
});

process.on('unhandledRejection', (err) => {
  console.error('[portal] unhandledRejection:', err.message);
});

process.on('uncaughtException', (err) => {
  console.error('[portal] uncaughtException:', err.message);
});
