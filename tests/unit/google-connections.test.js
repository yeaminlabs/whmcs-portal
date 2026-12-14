'use strict';

jest.mock('axios', () => ({ post: jest.fn(), get: jest.fn() }));

const fs = require('fs');
const os = require('os');
const path = require('path');
const axios = require('axios');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-google-conn-'));
process.env.GOOGLE_TOKENS_FILE = path.join(dir, 'legacy.json');
process.env.GOOGLE_TOKENS_DB = path.join(dir, 'connections.sqlite');
delete process.env.GOOGLE_TOKEN_KEY;

const gtokens = require('../../src/lib/google-tokens');
const { cached } = require('../../src/lib/cache');
const { purgeClientConnections } = require('../../src/lib/google-connections');

beforeEach(() => {
  jest.clearAllMocks();
  for (const c of ['c1', 'c2']) for (const t of ['analytics', 'searchconsole']) gtokens.del(c, t);
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('purgeClientConnections (closure building block)', () => {
  test('revokes the shared grant once, deletes every tool, and returns the tools removed', async () => {
    gtokens.set('c1', 'analytics', { access_token: 'AT1', refresh_token: 'RT1' });
    gtokens.set('c1', 'searchconsole', { access_token: 'AT2', refresh_token: 'RT2' });
    axios.post.mockResolvedValue({ data: {} });

    const removed = await purgeClientConnections('c1');

    expect(removed.sort()).toEqual(['analytics', 'searchconsole']);
    expect(axios.post).toHaveBeenCalledTimes(1);
    expect(axios.post.mock.calls[0][0]).toBe('https://oauth2.googleapis.com/revoke');
    expect(gtokens.get('c1')).toBeNull();
    expect(gtokens.tools('c1')).toEqual([]);
  });

  test('leaves other clients untouched', async () => {
    gtokens.set('c1', 'analytics', { access_token: 'AT1', refresh_token: 'RT1' });
    gtokens.set('c2', 'analytics', { access_token: 'AT-other', refresh_token: 'RT-other' });
    axios.post.mockResolvedValue({ data: {} });

    await purgeClientConnections('c1');

    expect(gtokens.get('c2').analytics.access_token).toBe('AT-other');
    expect(axios.post.mock.calls.every(([, body]) => !String(body).includes('RT-other'))).toBe(true);
  });

  test('clears cached Search Console data for that client only', async () => {
    gtokens.set('c1', 'searchconsole', { access_token: 'AT', refresh_token: 'RT' });
    await cached('sc:sites:c1', 60000, async () => 'stale');
    await cached('sc:data:c1:site:7:date', 60000, async () => 'stale');
    await cached('sc:sites:c2', 60000, async () => 'keep');
    axios.post.mockResolvedValue({ data: {} });

    await purgeClientConnections('c1');

    expect(await cached('sc:sites:c1', 60000, async () => 'fresh')).toBe('fresh');
    expect(await cached('sc:data:c1:site:7:date', 60000, async () => 'fresh')).toBe('fresh');
    expect(await cached('sc:sites:c2', 60000, async () => 'unused')).toBe('keep');
  });

  test('deletes local tokens even when Google revocation fails', async () => {
    gtokens.set('c1', 'analytics', { access_token: 'AT', refresh_token: 'RT' });
    axios.post.mockRejectedValue(new Error('network down'));

    await purgeClientConnections('c1');

    expect(gtokens.get('c1')).toBeNull();
  });

  test('a client with nothing connected is a no-op and makes no Google call', async () => {
    const removed = await purgeClientConnections('c1');
    expect(removed).toEqual([]);
    expect(axios.post).not.toHaveBeenCalled();
  });
});

describe('privacy policy commitments', () => {
  const fsView = fs.readFileSync(path.join(__dirname, '../../views/privacy.ejs'), 'utf8');

  test('states the exact data-use commitment', () => {
    expect(fsView).toContain('Google Analytics and Search Console data is not sold and is not used for advertising.');
    expect(fsView).toContain('We process it only to provide the reports you request in the portal');
    expect(fsView).toContain("we send requests to Google's APIs as needed");
  });

  test('states that tokens are deleted immediately when an account is closed', () => {
    expect(fsView).toContain('When your portal account is closed, we delete its Google tokens immediately.');
  });
});
