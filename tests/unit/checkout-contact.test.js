'use strict';

jest.mock('../../src/lib/whmcs', () => ({ call: jest.fn() }));
const whmcs = require('../../src/lib/whmcs');
const store = require('../../src/routes/store');

describe('registrar contact at checkout', () => {
  const req = { session: { clientId: 42 } };
  const complete = { firstname: 'Ada', lastname: 'Lovelace', address1: '1 Main St', city: 'Dhaka', country: 'BD', phonenumber: '+8801712345678' };

  afterEach(() => jest.clearAllMocks());

  test('complete domain profile needs no extra checkout fields', async () => {
    whmcs.call.mockResolvedValue({ result: 'success', client: complete });
    expect(store.registrationOrder({ form: { domainoption: 'register' } })).toBe(true);
    expect(await store.missingRegistrarContact(req)).toEqual([]);
  });

  test('incomplete profile identifies exactly the missing fields', async () => {
    whmcs.call.mockResolvedValue({ result: 'success', client: { ...complete, address1: '', city: '' } });
    expect(await store.missingRegistrarContact(req)).toEqual([
      { name: 'address1', label: 'Address' }, { name: 'city', label: 'City' },
    ]);
  });

  test('resolved contact fields clear the checkout requirement', async () => {
    whmcs.call.mockResolvedValueOnce({ result: 'success', client: { ...complete, city: '' } })
      .mockResolvedValueOnce({ result: 'success', client: complete });
    expect(await store.missingRegistrarContact(req)).toEqual([{ name: 'city', label: 'City' }]);
    expect(await store.missingRegistrarContact(req)).toEqual([]);
  });
});
