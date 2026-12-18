'use strict';

jest.mock('../../src/lib/client', () => ({ getClient: jest.fn(), invalidateClient: jest.fn() }));

const fs = require('fs');
const path = require('path');
const ejs = require('ejs');
const whmcs = require('../../src/lib/whmcs');
const { getClient } = require('../../src/lib/client');
const profile = require('../../src/lib/profile');
const { countries } = require('../../src/lib/countries');
const portal = require('../../src/routes/portal');

const handler = (method) => portal.stack
  .find((l) => l.route?.path === '/profile' && l.route.methods[method]).route.stack.at(-1).handle;

const stored = {
  firstname: 'A', lastname: 'B', email: 'a@example.com', companyname: 'Acme', tax_id: 'T1',
  address1: '1 Road', address2: 'Flat 2', city: 'Dhaka', state: 'Dhaka', postcode: '1207', country: 'BD',
  phonenumber: '1712345678', phonecc: '880', telephoneNumber: '+880.1712345678',
  customfields: [{ id: 9, value: 'Google' }, { id: 11, value: 'REG-é7' }],
};
const body = {
  firstname: 'A', lastname: 'B', email: 'a@example.com', companyname: 'Acme', tax_id: 'T1',
  address1: '1 Road', address2: 'Flat 2', city: 'Dhaka', state: 'Dhaka', postcode: '1207', country: 'BD',
  phone_country: 'BD', phonenumber: '01712-345678', customfield_9: 'Friend',
};

async function post(input) {
  const res = { locals: { t: (k) => k }, redirect: jest.fn(), render: jest.fn() };
  await handler('post')({ body: input, session: { clientId: 7 } }, res);
  return res;
}

describe('profile save', () => {
  let call;
  beforeEach(() => {
    call = jest.spyOn(whmcs, 'call').mockImplementation(async (action) => (
      action === 'GetClientsDetails' ? { result: 'success', client: stored } : { result: 'success' }));
  });
  afterEach(() => call.mockRestore());
  const sent = () => call.mock.calls.find(([a]) => a === 'UpdateClient')?.[1];

  test('sends every client field to UpdateClient', async () => {
    const res = await post(body);
    expect(res.redirect).toHaveBeenCalledWith('/profile?updated=1');
    const { customfields, ...fields } = sent();
    expect(fields).toEqual({
      clientid: 7, firstname: 'A', lastname: 'B', email: 'a@example.com', phonenumber: '+880.1712345678',
      companyname: 'Acme', tax_id: 'T1', address1: '1 Road', address2: 'Flat 2', city: 'Dhaka',
      state: 'Dhaka', postcode: '1207', country: 'BD',
    });
    // The internal registrar id survives; lengths are in bytes for PHP.
    expect(Buffer.from(customfields, 'base64').toString()).toBe('a:2:{i:9;s:6:"Friend";i:11;s:7:"REG-é7";}');
  });

  test('never saves the email address as the company name', async () => {
    await post({ ...body, companyname: 'A@Example.com' });
    expect(sent().companyname).toBe('');
  });

  test('rejects an unknown country code and keeps the typed values', async () => {
    const res = await post({ ...body, country: 'ZZ' });
    expect(sent()).toBeUndefined();
    expect(res.render).toHaveBeenCalledWith('profile', expect.objectContaining({
      error: 'prof.invalid', phone: { iso: 'BD', national: '01712-345678' },
    }));
  });

  test('a complete profile loads into the form', async () => {
    getClient.mockResolvedValue({ client: stored });
    const res = { locals: {}, render: jest.fn() };
    await handler('get')({ query: {}, session: { clientId: 7 } }, res);
    const locals = res.render.mock.calls[0][1];
    expect(locals.phone).toEqual({ iso: 'BD', national: '1712345678' });
    const view = path.join(__dirname, '../../views/profile.ejs');
    // Render the page body only; the shared head and foot need the whole app shell.
    const source = fs.readFileSync(view, 'utf8').replace(/<%- include\('_(head|foot)'\) %>/g, '');
    const html = ejs.render(source, { ...locals, t: (k) => k, icon: () => '', session: {} }, { filename: view });
    for (const name of ['firstname', 'lastname', 'email', 'phone_country', 'phonenumber', 'companyname', 'tax_id',
      'address1', 'address2', 'city', 'state', 'postcode', 'country', 'customfield_9']) {
      expect(html).toContain(`name="${name}"`);
    }
    expect(html).not.toContain('customfield_11');
    expect(html).toContain('value="BD" selected');
    expect(html).toContain('value="Google" selected');
  });
});

describe('WHMCS phone format', () => {
  test.each([
    ['BD', '01712345678', '+880.1712345678'],
    ['BD', '+880 1712-345678', '+880.1712345678'],
    ['CA', '(778) 538-2250', '+1.7785382250'],
    ['GB', '07400 123456', '+44.7400123456'],
    ['BD', '', ''],
  ])('%s %s -> %s', (iso, input, out) => expect(profile.formatPhone(iso, input)).toBe(out));

  test('splits stored numbers, preferring the address country for shared codes', () => {
    expect(profile.splitPhone({ telephoneNumber: '+1.7785382250', country: 'CA' })).toEqual({ iso: 'CA', national: '7785382250' });
    expect(profile.splitPhone({ phonenumber: '01712345678', country: 'BD' })).toEqual({ iso: 'BD', national: '01712345678' });
  });
});
