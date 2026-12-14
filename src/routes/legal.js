'use strict';

const express = require('express');

const router = express.Router();

// Public policy for the client portal. Served on the portal's own domain so the
// login, sign-up and Google consent pages never depend on WHMCS's internal URL.
router.get('/privacy', (req, res) => {
  res.render('privacy', {
    title: 'Privacy Policy',
    publicPage: !req.session.clientId,
    updatedOn: '2026-12-14',
  });
});

module.exports = router;
