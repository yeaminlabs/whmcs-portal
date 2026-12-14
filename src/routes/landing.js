'use strict';

const express = require('express');

const router = express.Router();

// Existing public Terms of Service for SNBD HOST services (verified live). The portal links
// to it rather than copying the text, so the two cannot drift apart.
const TERMS_URL = 'https://snbdhost.com/terms';

// Public homepage for signed-out visitors. Signed-in visitors fall through to the dashboard.
router.get('/', (req, res, next) => {
  if (req.session && req.session.clientId) return next();
  res.render('landing', { title: 'SNBD HOST Client Portal', publicPage: true });
});

// Stable portal-domain address for the Terms of Service (used in Google OAuth branding).
router.get('/terms', (req, res) => {
  res.redirect(302, TERMS_URL);
});

module.exports = router;
module.exports.TERMS_URL = TERMS_URL;
