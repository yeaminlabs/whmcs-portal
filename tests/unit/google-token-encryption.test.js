'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const KEY_A = crypto.randomBytes(32).toString('base64');
const KEY_B = crypto.randomBytes(32).toString('base64');
const SECRET = 'fixture-refresh-secret-value';

let dir;
const SAVED = {};

function useEnv(vars) {
  for (const k of ['GOOGLE_TOKENS_FILE', 'GOOGLE_TOKENS_DB', 'GOOGLE_TOKEN_KEY']) {
    if (!(k in SAVED)) SAVED[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  jest.resetModules();
  return require('../../src/lib/google-tokens');
}

function rawRows() {
  const db = new Database(process.env.GOOGLE_TOKENS_DB, { readonly: true });
  try {
    return db.prepare('SELECT client_id, tool, token FROM google_connections ORDER BY client_id, tool').all();
  } finally { db.close(); }
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-google-enc-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

afterAll(() => {
  for (const k of Object.keys(SAVED)) {
    if (SAVED[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED[k];
  }
});

const paths = () => ({
  GOOGLE_TOKENS_FILE: path.join(dir, 'legacy.json'),
  GOOGLE_TOKENS_DB: path.join(dir, 'connections.sqlite'),
});

describe('Google token encryption at rest', () => {
  test('without GOOGLE_TOKEN_KEY the store keeps today\'s plaintext behaviour', () => {
    const store = useEnv({ ...paths(), GOOGLE_TOKEN_KEY: undefined });
    expect(store.isEncryptionEnabled()).toBe(false);
    store.set('c1', 'analytics', { access_token: SECRET });
    const [row] = rawRows();
    expect(row.token.startsWith('{')).toBe(true);
    expect(row.token).toContain(SECRET);
  });

  test('with a key, tokens are encrypted on disk and read back unchanged', () => {
    const store = useEnv({ ...paths(), GOOGLE_TOKEN_KEY: KEY_A });
    expect(store.isEncryptionEnabled()).toBe(true);
    store.set('c1', 'analytics', { access_token: SECRET, refresh_token: 'fixture-refresh' });
    const [row] = rawRows();
    expect(row.token.startsWith('enc1:')).toBe(true);
    expect(row.token).not.toContain(SECRET);
    expect(row.token).not.toContain('fixture-refresh');
    expect(store.get('c1').analytics).toEqual({ access_token: SECRET, refresh_token: 'fixture-refresh' });
  });

  test('a refresh token survives an update when the stored row is encrypted', () => {
    const store = useEnv({ ...paths(), GOOGLE_TOKEN_KEY: KEY_A });
    store.set('c1', 'analytics', { refresh_token: 'fixture-refresh', access_token: 'old' });
    store.set('c1', 'analytics', { access_token: 'new', refresh_token: undefined });
    expect(store.get('c1').analytics).toEqual({ refresh_token: 'fixture-refresh', access_token: 'new' });
  });

  test('plaintext rows written before the key was set remain readable after it is enabled', () => {
    const plain = useEnv({ ...paths(), GOOGLE_TOKEN_KEY: undefined });
    plain.set('c1', 'analytics', { access_token: SECRET });
    const enabled = useEnv({ ...paths(), GOOGLE_TOKEN_KEY: KEY_A });
    expect(enabled.get('c1').analytics.access_token).toBe(SECRET);
  });

  test('encryptExisting converts plaintext rows once and is idempotent', () => {
    const plain = useEnv({ ...paths(), GOOGLE_TOKEN_KEY: undefined });
    plain.set('c1', 'analytics', { access_token: 'one' });
    plain.set('c2', 'searchconsole', { access_token: 'two' });
    const store = useEnv({ ...paths(), GOOGLE_TOKEN_KEY: KEY_A });
    expect(store.encryptExisting()).toBe(2);
    expect(rawRows().every((r) => r.token.startsWith('enc1:'))).toBe(true);
    expect(store.get('c1').analytics.access_token).toBe('one');
    expect(store.get('c2').searchconsole.access_token).toBe('two');
    expect(store.encryptExisting()).toBe(0);
  });

  test('encryptExisting refuses to run without a key', () => {
    const store = useEnv({ ...paths(), GOOGLE_TOKEN_KEY: undefined });
    expect(() => store.encryptExisting()).toThrow('GOOGLE_TOKEN_KEY is not set');
  });

  test('an encrypted row with no key configured is treated as not connected, without throwing', () => {
    const enc = useEnv({ ...paths(), GOOGLE_TOKEN_KEY: KEY_A });
    enc.set('c1', 'analytics', { access_token: SECRET });
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const noKey = useEnv({ ...paths(), GOOGLE_TOKEN_KEY: undefined });
    expect(noKey.get('c1')).toBeNull();
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('GOOGLE_TOKEN_KEY is not set'));
  });

  test('the wrong key fails authentication and is treated as not connected', () => {
    const enc = useEnv({ ...paths(), GOOGLE_TOKEN_KEY: KEY_A });
    enc.set('c1', 'analytics', { access_token: SECRET });
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const wrong = useEnv({ ...paths(), GOOGLE_TOKEN_KEY: KEY_B });
    expect(wrong.get('c1')).toBeNull();
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('could not be decrypted'));
  });

  test('a key that is not 32 bytes is rejected at load, with no default', () => {
    const short = Buffer.from('too-short').toString('base64');
    expect(() => useEnv({ ...paths(), GOOGLE_TOKEN_KEY: short })).toThrow('32-byte key');
  });
});
