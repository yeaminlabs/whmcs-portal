'use strict';
jest.mock('../../src/lib/whmcs', () => ({ call: jest.fn() }));
const whmcs = require('../../src/lib/whmcs');
const { missingRegistrarContact } = require('../../src/routes/store');
describe('registration contact', () => {
  test('returns missing name for incomplete client', async () => {
    whmcs.call.mockResolvedValue({ result: 'success', client: { firstname: 'A', address1: 'x', city: 'x', country: 'BD', phonenumber: '123' } });
    expect(await missingRegistrarContact({ session: { clientId: 7 } })).toEqual([{ name: 'lastname', label: 'Last name' }]);
  });
  test('complete profile is accepted', async () => {
    whmcs.call.mockResolvedValue({ result: 'success', client: { firstname: 'A', lastname: 'B', address1: 'x', city: 'x', country: 'BD', phonenumber: '123' } });
    expect(await missingRegistrarContact({ session: { clientId: 7 } })).toEqual([]);
  });
});
