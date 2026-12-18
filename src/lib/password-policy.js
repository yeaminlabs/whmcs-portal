'use strict';

/**
 * The WHMCS password policy (tblconfiguration PasswordMinimumLength=12, RequiredPWStrength=50).
 * The API and User::updatePassword do not enforce it, only WHMCS's own forms do, so the portal must.
 * The API cannot read these settings: change them here when they change in WHMCS.
 */
const MIN_LENGTH = 12;
const MIN_STRENGTH = 50;

/** Same scoring as WHMCS assets/js/PasswordStrength.js. */
function strength(pw) {
  const count = (re) => Math.min((pw.match(re) || []).length, 3);
  const score = Math.min(pw.length, 5) * 10 - 20 + count(/[0-9]/g) * 10 + count(/\W/g) * 15 + count(/[A-Z]/g) * 10;
  return Math.max(0, Math.min(100, score));
}

const meetsPolicy = (pw) => pw.length >= MIN_LENGTH && pw.length <= 512
  && /[a-z]/i.test(pw) && /[0-9]/.test(pw) && strength(pw) >= MIN_STRENGTH;

module.exports = { MIN_LENGTH, MIN_STRENGTH, strength, meetsPolicy };
