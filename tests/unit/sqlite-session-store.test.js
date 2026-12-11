'use strict';

const os = require('os');
const path = require('path');
const fs = require('fs');
const SqliteStore = require('../../src/lib/sqlite-session-store');

function promisify(fn, ...args) {
  return new Promise((resolve, reject) =>
    fn.call(null, ...args, (err, result) => err ? reject(err) : resolve(result))
  );
}

describe('SqliteStore', () => {
  let dbFile;
  let store;

  beforeEach(() => {
    dbFile = path.join(os.tmpdir(), `sessions-test-${Date.now()}.sqlite`);
    store = new SqliteStore({ file: dbFile });
  });

  afterEach(() => {
    clearInterval(store._timer);
    store._db.close();
    try { fs.unlinkSync(dbFile); } catch (_) {}
  });

  it('creates the db file on construction', () => {
    expect(fs.existsSync(dbFile)).toBe(true);
  });

  it('sets and gets a session', async () => {
    const sess = { cookie: { maxAge: 3600 }, userId: 42 };
    await promisify(store.set.bind(store), 'sid1', sess);
    const got = await promisify(store.get.bind(store), 'sid1');
    expect(got).toMatchObject({ userId: 42 });
  });

  it('returns null for a missing session', async () => {
    const got = await promisify(store.get.bind(store), 'nope');
    expect(got).toBeNull();
  });

  it('destroys a session', async () => {
    const sess = { cookie: { maxAge: 3600 }, userId: 7 };
    await promisify(store.set.bind(store), 'sid2', sess);
    await promisify(store.destroy.bind(store), 'sid2');
    const got = await promisify(store.get.bind(store), 'sid2');
    expect(got).toBeNull();
  });

  it('sessions survive a store restart (simulates service restart)', async () => {
    const sess = { cookie: { maxAge: 3600 }, userId: 99 };
    await promisify(store.set.bind(store), 'persistent-sid', sess);
    clearInterval(store._timer);
    store._db.close();

    // Simulate restart: open a new store instance on the same file
    const store2 = new SqliteStore({ file: dbFile });
    try {
      const got = await promisify(store2.get.bind(store2), 'persistent-sid');
      expect(got).toMatchObject({ userId: 99 });
    } finally {
      clearInterval(store2._timer);
      store2._db.close();
    }
  });
});
