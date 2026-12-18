'use strict';

/** Phone and custom-field handling for the Profile page, in the formats WHMCS uses. */
const { getCountries, getCountryCallingCode, parsePhoneNumberFromString } = require('libphonenumber-js');
const { countries } = require('./countries');

// Calling codes shared by several countries: which one to show when the address does not decide.
const MAIN_COUNTRY = { 1: 'US', 7: 'RU', 39: 'IT', 44: 'GB', 47: 'NO', 61: 'AU', 212: 'MA', 262: 'RE', 290: 'SH', 358: 'FI', 590: 'GP', 599: 'CW' };

const flag = (iso) => String.fromCodePoint(...[...iso].map((c) => 127397 + c.charCodeAt(0)));
const names = new Map(countries.map((c) => [c.code, c.name]));

const dialCodes = getCountries()
  .map((iso) => ({ iso, cc: getCountryCallingCode(iso), flag: flag(iso), name: names.get(iso) || iso }))
  .sort((a, b) => a.name.localeCompare(b.name));
const byIso = new Map(dialCodes.map((d) => [d.iso, d]));

function isoForCode(cc, addressCountry) {
  if (byIso.get(addressCountry)?.cc === cc) return addressCountry;
  if (MAIN_COUNTRY[cc]) return MAIN_COUNTRY[cc];
  return dialCodes.find((d) => d.cc === cc)?.iso || '';
}

/** WHMCS client record -> { iso, national } for the two phone inputs. */
function splitPhone(client = {}) {
  const country = String(client.country || client.countrycode || '').toUpperCase();
  const stored = String(client.phonenumber || '').trim();
  const full = String(client.telephoneNumber || client.phonenumberformatted || stored).trim();
  const dotted = /^\+(\d{1,4})\.(.*)$/.exec(full);
  if (dotted) return { iso: isoForCode(dotted[1], country), national: dotted[2] };
  if (stored.startsWith('+')) {
    const parsed = parsePhoneNumberFromString(stored);
    if (parsed) return { iso: isoForCode(parsed.countryCallingCode, country), national: parsed.nationalNumber };
  }
  const cc = String(client.phonecc || '');
  return { iso: (cc && isoForCode(cc, country)) || (byIso.has(country) ? country : 'BD'), national: stored };
}

/** Selected country + typed number -> WHMCS "+CC.NUMBER", or '' when no number. */
function formatPhone(iso, input) {
  const raw = String(input || '').trim();
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  const known = byIso.has(iso) ? iso : undefined;
  const parsed = parsePhoneNumberFromString(raw.startsWith('+') ? `+${digits}` : digits, known);
  if (parsed && parsed.isPossible()) return `+${parsed.countryCallingCode}.${parsed.nationalNumber}`;
  if (!known || raw.startsWith('+')) return raw.startsWith('+') ? `+${digits}` : digits;
  // Unrecognised length: keep the digits, minus the national trunk zero (significant in Italy).
  return `+${byIso.get(known).cc}.${known === 'IT' ? digits : digits.replace(/^0+/, '')}`;
}

/**
 * Client custom fields a customer may edit. The WHMCS API cannot list definitions, so these
 * mirror tblcustomfields. Field 11 (registrantContactId) is internal and deliberately absent.
 */
const CUSTOM_FIELDS = [
  { id: 9, labelKey: 'prof.howFound', options: ['Facebook Group', 'Google', 'Friend', 'Advertisement', 'Hablu Programmer', 'Ostad', 'Other'] },
];

function customValues(client = {}) {
  const raw = client.customfields?.customfield || client.customfields || [];
  return Object.fromEntries((Array.isArray(raw) ? raw : [raw]).filter((f) => f && f.id != null).map((f) => [Number(f.id), String(f.value ?? '')]));
}

/** UpdateClient wants base64(PHP serialize([id => value])). */
function encodeCustomFields(values) {
  const entries = Object.entries(values);
  const body = entries.map(([id, v]) => `i:${Number(id)};s:${Buffer.byteLength(String(v))}:"${v}";`).join('');
  return Buffer.from(`a:${entries.length}:{${body}}`).toString('base64');
}

module.exports = { dialCodes, splitPhone, formatPhone, CUSTOM_FIELDS, customValues, encodeCustomFields };
