#!/usr/bin/env node
'use strict';

// One-time conversion of plaintext Google connection rows to encrypted rows.
// Usage (on the server, with the same environment as the portal service):
//   GOOGLE_TOKEN_KEY=<base64 32-byte key> node scripts/encrypt-google-tokens.js
// Safe to run more than once. Exits non-zero when no key is configured.

const store = require('../src/lib/google-tokens');

if (!store.isEncryptionEnabled()) {
  console.error('GOOGLE_TOKEN_KEY is not set. Nothing was changed.');
  process.exit(1);
}
const converted = store.encryptExisting();
console.log(`Encrypted ${converted} plaintext Google connection row(s).`);
