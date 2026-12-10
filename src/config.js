require('dotenv').config();

function required(name, fallback = '') {
  return process.env[name] || fallback;
}

const DEFAULT_SESSION_SECRET = 'dev-only-change-me';

const config = {
  port: parseInt(process.env.PORT || '3000', 10),
  sessionSecret: process.env.SESSION_SECRET || DEFAULT_SESSION_SECRET,
  portalBaseUrl: (process.env.PORTAL_BASE_URL || '').replace(/\/+$/, ''),
  ssoSharedSecret: process.env.SSO_SHARED_SECRET || '',
  whmcsUrl: (process.env.WHMCS_URL || '').replace(/\/+$/, ''),
  // Public WHMCS address for reading store pages; leave empty to use the one in WHMCS's product URLs.
  whmcsStoreUrl: (process.env.WHMCS_STORE_URL || '').replace(/\/+$/, ''),
  whmcsIdentifier: process.env.WHMCS_IDENTIFIER || '',
  whmcsSecret: process.env.WHMCS_SECRET || '',
  mockMode: String(process.env.MOCK_MODE || 'false').toLowerCase() === 'true',
  stripe: {
    secretKey: process.env.STRIPE_SECRET_KEY || '',
    publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || '',
    currencyId: parseInt(process.env.STRIPE_CURRENCY_ID || '0', 10) || null,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
  },
  bkash: {
    appKey: process.env.BKASH_APP_KEY || '',
    appSecret: process.env.BKASH_APP_SECRET || '',
    username: process.env.BKASH_USERNAME || '',
    password: process.env.BKASH_PASSWORD || '',
    sandbox: String(process.env.BKASH_SANDBOX || 'false').toLowerCase() === 'true',
    feePercent: Number(process.env.BKASH_FEE_PERCENT || 0) || 0,
    currencyId: parseInt(process.env.BKASH_CURRENCY_ID || '0', 10) || null,
  },
  googleClientId: process.env.GOOGLE_CLIENT_ID || '219815663641-p50rq613ol3ilqgbotogg4bb4hvg9s1e.apps.googleusercontent.com',
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
  // Target release shown by the client-facing n8n update card. The bridge still
  // owns the actual update operation and validates service ownership.
  n8nTargetVersion: process.env.N8N_TARGET_VERSION || '2.31.6',
  uptimerobot: {
    apiKey: process.env.UPTIMEROBOT_API_KEY || '',
    baseUrl: 'https://api.uptimerobot.com/v3',
  },
  mailgun: {
    apiKey: process.env.MAILGUN_API_KEY || '',
    domain: process.env.MAILGUN_DOMAIN || 'snbdhost.com',
    from: process.env.MAILGUN_FROM || 'SNBD HOST <postmaster@snbdhost.com>',
    baseUrl: (process.env.MAILGUN_API_BASE_URL || 'https://api.mailgun.net/v3').replace(/\/+$/, ''),
  },
};

config.bridge = {
  url: process.env.BRIDGE_URL || `${config.whmcsUrl}/modules/addons/snbd_portal_bridge/bridge.php`,
  secret: process.env.BRIDGE_SECRET || '',
};

config.stripe.enabled = Boolean(config.stripe.secretKey && config.stripe.publishableKey);
config.uptimerobot.enabled = Boolean(config.uptimerobot.apiKey);
config.mailgun.enabled = Boolean(config.mailgun.apiKey && config.mailgun.domain && config.mailgun.from);
config.bkash.enabled = Boolean(config.bkash.appKey && config.bkash.appSecret && config.bkash.username && config.bkash.password);
config.useMock = config.mockMode || !config.whmcsUrl || !config.whmcsIdentifier || !config.whmcsSecret;
config.bridge.enabled = Boolean(config.bridge.secret) && !config.useMock;

if (process.env.NODE_ENV === 'production') {
  const errors = [];
  if (!process.env.SESSION_SECRET || config.sessionSecret === DEFAULT_SESSION_SECRET) {
    errors.push('SESSION_SECRET must be set to a strong random value in production (not the default).');
  }
  if (config.useMock && !config.mockMode) {
    errors.push('WHMCS_URL, WHMCS_IDENTIFIER, and WHMCS_SECRET must all be set in production. Set MOCK_MODE=true to opt in to demo data intentionally.');
  }
  if (errors.length) {
    for (const e of errors) console.error('[config] FATAL:', e);
    process.exit(1);
  }
}

module.exports = config;
