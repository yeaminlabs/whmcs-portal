'use strict';

const crypto = require('crypto');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const SKIP_PATHS = new Set([
  '/login', '/register', '/forgot-password', '/reset-password',
  '/auth/google', '/logout', '/google/callback',
]);

function generateToken() {
  return crypto.randomBytes(24).toString('hex');
}

function csrfMiddleware(req, res, next) {
  if (!req.session) return next();
  if (!req.session.csrfToken) {
    req.session.csrfToken = generateToken();
  }
  res.locals.csrfToken = req.session.csrfToken;

  if (SAFE_METHODS.has(req.method)) return next();
  if (SKIP_PATHS.has(req.path)) return next();
  if (!req.session.clientId) return next();

  const submitted = (req.body && req.body._csrf) || req.headers['x-csrf-token'];
  if (!submitted || submitted !== req.session.csrfToken) {
    return res.status(403).render('error', {
      title: 'Forbidden',
      message: 'Invalid or missing CSRF token. Please go back and try again.',
      back: req.get('Referrer') || '/',
    });
  }
  next();
}

module.exports = { csrfMiddleware };
