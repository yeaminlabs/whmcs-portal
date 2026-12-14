'use strict';

const express = require('express');
const config = require('../config');
const { verify } = require('../lib/internal-purge');
const { purgeClientConnections } = require('../lib/google-connections');

const router = express.Router();

// Called by the WHMCS bridge when a client is closed or deleted. Not a user route: it
// has no session, so it is protected only by the signed request. It fails closed when
// no BRIDGE_SECRET is configured.
router.post('/internal/google/purge', async (req, res) => {
  const secret = config.bridge && config.bridge.secret;
  if (!secret) return res.status(503).json({ error: 'not_configured' });
  const body = req.body || {};
  if (!verify({ clientId: body.clientId, ts: body.ts, sig: body.sig, secret })) {
    return res.status(403).json({ error: 'bad_signature' });
  }
  try {
    const removed = await purgeClientConnections(String(body.clientId));
    return res.json({ ok: true, removed: removed.length });
  } catch {
    return res.status(500).json({ error: 'purge_failed' });
  }
});

module.exports = router;
