// One tab at a time at the engine's file system (lib/engine.js guardSyncfs): every FS.syncfs - the
// app's own and the engine's (CreateWallet and DeleteWallet call FS.syncfs themselves) - first asks
// whether this tab still holds the wallet. A tab that let it go, or lost it, writes nothing: its copy
// of /beam_wallet is older, and IDBFS would write it over the newer files and delete the rest.
import test from 'node:test';
import assert from 'node:assert/strict';
import { guardSyncfs, tabGuard } from '../../src/lib/engine.js';

function fakeModule() {
  const calls = [];
  const FS = {
    syncfs(populate, callback) {
      calls.push(populate);
      setImmediate(() => callback(null));
    },
  };
  return { M: { FS }, calls };
}

test('a flush goes through while this tab holds the wallet, and is refused (not run) once it does not', async () => {
  const ok = { value: true };
  const { M, calls } = fakeModule();
  guardSyncfs(M, { confirmWrite: async () => ok.value });
  const run = (...a) => new Promise((resolve) => M.FS.syncfs(...a, (err) => resolve(err)));
  assert.equal(await run(false), null);
  assert.equal(await new Promise((resolve) => M.FS.syncfs((err) => resolve(err))), null, 'syncfs(callback), as the engine calls it');
  assert.deepEqual(calls, [false, false]);
  ok.value = false;
  const before = tabGuard.refused;
  const err = await run(false);
  assert.equal(err && err.code, 'other_tab');
  assert.equal(tabGuard.refused, before + 1);
  assert.deepEqual(calls, [false, false], 'the real syncfs did not run');
  guardSyncfs(M, { confirmWrite: async () => true });
  assert.equal(await run(false) && 'refused', 'refused', 'wrapped once: a second guard does not replace the first');
});

// ---------------------------------------------------------------- one instant per save (0.2.33)
// Emscripten's IDBFS.syncfs, as in emsdk 3.1.10: list the files, wait for IndexedDB, then copy.
function fakeIdbfs(files) {
  const IDBFS = {
    getLocalSet: (mount, cb) => cb(null, { type: 'local', entries: Object.fromEntries(Object.keys(files).map((k) => [k, { timestamp: files[k].at }])) }),
    getRemoteSet: (mount, cb) => setTimeout(() => cb(null, { type: 'remote', entries: {} }), 5),
    reconcile: (src, dst, cb) => {
      const copied = {};
      for (const k of Object.keys(src.entries)) copied[k] = files[k] ? files[k].data : '(gone)';
      IDBFS.lastCopy = copied;
      cb(null);
    },
    syncfs: (mount, populate, cb) =>
      IDBFS.getLocalSet(mount, (e, local) => IDBFS.getRemoteSet(mount, (e2, remote) => IDBFS.reconcile(populate ? remote : local, populate ? local : remote, cb))),
  };
  return IDBFS;
}

test('a save copies the wallet files as they were at one moment, never a list from before the wait', async () => {
  const { snapshotIdbfs } = await import('../../src/lib/engine.js');
  const files = { '/w/wallet.db': { at: 1, data: 'db-v1' } };
  const IDBFS = fakeIdbfs(files);
  const M = { FS: { filesystems: { IDBFS } } };
  assert.equal(snapshotIdbfs(M), true);
  assert.equal(snapshotIdbfs(M), false, 'once');
  const saved = new Promise((r) => IDBFS.syncfs({ mountpoint: '/w' }, false, r));
  // The engine writes while the save waits for IndexedDB: a journal appears, the database changes.
  files['/w/wallet.db-journal'] = { at: 2, data: 'journal' };
  files['/w/wallet.db'] = { at: 2, data: 'db-half-written' };
  await saved;
  assert.deepEqual(IDBFS.lastCopy, { '/w/wallet.db': 'db-half-written', '/w/wallet.db-journal': 'journal' }, 'the journal goes with the database it belongs to');

  // Reading back (populate) is left as it was.
  let src = null;
  IDBFS.reconcile = ((orig) => (s, d, cb) => { src = s; orig(s, d, cb); })(IDBFS.reconcile);
  await new Promise((r) => IDBFS.syncfs({ mountpoint: '/w' }, true, r));
  assert.equal(src.type, 'remote');
});

test('saves run one at a time; those asked while one runs are answered by one later save', async () => {
  const log = [];
  const FS = {
    syncfs(populate, callback) {
      log.push(`start ${populate}`);
      setTimeout(() => {
        log.push(`end ${populate}`);
        callback(null);
      }, 10);
    },
  };
  guardSyncfs({ FS }, { confirmWrite: async () => true });
  const answers = [];
  const ask = (populate) => new Promise((r) => (populate === undefined ? FS.syncfs : (cb) => FS.syncfs(populate, cb))((e) => { answers.push(e); r(); }));
  await Promise.all([ask(true), ask(false), ask(false), ask()]);
  assert.deepEqual(log, ['start true', 'end true', 'start false', 'end false'], 'three writes asked together: one save');
  assert.deepEqual(answers, [null, null, null, null], 'every caller answered');
});

test('a save that never answers: its callers hear "failed" after the watchdog, the next save waits for its real end', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'warn', () => {});
  const calls = [];
  const FS = { syncfs(populate, callback) { calls.push(callback); } };
  guardSyncfs({ FS }, { confirmWrite: async () => true });
  const first = new Promise((r) => FS.syncfs(true, r));
  for (let i = 0; i < 5; i++) await Promise.resolve();
  t.mock.timers.tick(1000);
  const second = new Promise((r) => FS.syncfs(false, r));
  assert.equal(calls.length, 1, 'the second waits');
  t.mock.timers.tick(14000);
  const err = await first;
  assert.match(String(err && err.message), /did not finish in time/, 'the caller is not held');
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(calls.length, 1, 'but two saves never run at once (two file lists could leave an old journal)');
  calls[0](null); // the late end: the first's caller was already answered, the next one may go now
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(calls.length, 2, 'then the next one goes');
  calls[1](null);
  assert.equal(await second, null);
});

test('a request queued behind a save that never ends is answered too (a lock never waits for good)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'warn', () => {});
  const calls = [];
  const FS = { syncfs(populate, callback) { calls.push(callback); } };
  guardSyncfs({ FS }, { confirmWrite: async () => true });
  const stuck = new Promise((r) => FS.syncfs(false, r));
  for (let i = 0; i < 5; i++) await Promise.resolve();
  t.mock.timers.tick(5000);
  const queued = new Promise((r) => FS.syncfs(true, r)); // e.g. the final save of a lock
  t.mock.timers.tick(10000);
  assert.match(String((await stuck).message), /did not finish in time/);
  t.mock.timers.tick(5000);
  assert.match(String((await queued).message), /did not finish in time/, 'answered 15 s after it was asked, though it never ran');
  assert.equal(calls.length, 1, 'and it did not run beside the stuck one');
  const later = new Promise((r) => FS.syncfs(true, r)); // does not join the answered request: its own turn
  calls[0](null);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(calls.length, 2, 'once the stuck save ends, the timed-out load is dropped and the later request runs');
  calls[1](null);
  assert.equal(await later, null);
});

test('a load that ran out of time never runs late; timed-out saves do not pile up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'warn', () => {});
  const calls = [];
  const FS = { syncfs(populate, callback) { calls.push({ populate, callback }); } };
  guardSyncfs({ FS }, { confirmWrite: async () => true });
  const stuck = new Promise((r) => FS.syncfs(false, r));
  for (let i = 0; i < 5; i++) await Promise.resolve();
  const load = new Promise((r) => FS.syncfs(true, r));
  const saves = [];
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(16000);
    saves.push(new Promise((r) => FS.syncfs(false, r))); // one per commit while the first hangs
  }
  assert.match(String((await load).message), /did not finish in time/);
  for (const p of saves.slice(0, 2)) assert.match(String((await p).message), /did not finish in time/);
  calls[0].callback(null); // the hang clears
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.deepEqual(calls.map((c) => c.populate), [false, false], 'the late load was dropped, and only the newest save ran');
  calls[1].callback(null);
  assert.equal(await saves[2], null);
});

test('a file copied in the millisecond it was written is written again next time, even if its time did not move', async () => {
  const { snapshotIdbfs } = await import('../../src/lib/engine.js');
  const store = {}; // what IndexedDB holds: path -> {at, data}
  const files = {};
  const IDBFS = {
    getLocalSet: (m, cb) => cb(null, { type: 'local', entries: Object.fromEntries(Object.entries(files).map(([k, f]) => [k, { timestamp: new Date(f.at) }])) }),
    getRemoteSet: (m, cb) => setTimeout(() => cb(null, { type: 'remote', entries: Object.fromEntries(Object.entries(store).map(([k, f]) => [k, { timestamp: new Date(f.at) }])) }), 2),
    reconcile: (src, dst, cb) => {
      for (const k of Object.keys(src.entries)) if (!dst.entries[k] || dst.entries[k].timestamp.getTime() !== src.entries[k].timestamp.getTime()) store[k] = { ...files[k] };
      for (const k of Object.keys(dst.entries)) if (!src.entries[k]) delete store[k];
      cb(null);
    },
    syncfs: (m, populate, cb) => IDBFS.getLocalSet(m, (e, l) => IDBFS.getRemoteSet(m, (e2, r) => IDBFS.reconcile(populate ? r : l, populate ? l : r, cb))),
  };
  snapshotIdbfs({ FS: { filesystems: { IDBFS } } });
  const save = () => new Promise((r) => IDBFS.syncfs({}, false, r));

  // The save lands mid-transaction, in the same millisecond the engine wrote the database.
  const t0 = Date.now() + 10;
  const realNow = Date.now;
  Date.now = () => t0;
  files['/w/wallet.db'] = { at: t0, data: 'half' };
  files['/w/wallet.db-journal'] = { at: t0, data: 'journal' };
  await save();
  // Same millisecond: the transaction completes; the journal goes, the database's time stays.
  files['/w/wallet.db'] = { at: t0, data: 'whole' };
  delete files['/w/wallet.db-journal'];
  Date.now = () => t0 + 50;
  await save();
  Date.now = realNow;
  assert.deepEqual(store, { '/w/wallet.db': { at: t0, data: 'whole' } }, 'never a half-written database without its journal');
});

test('the "write again" marks survive a failed save', async () => {
  const { snapshotIdbfs } = await import('../../src/lib/engine.js');
  const store = {};
  const files = {};
  let failNext = false;
  const IDBFS = {
    getLocalSet: (m, cb) => cb(null, { type: 'local', entries: Object.fromEntries(Object.entries(files).map(([k, f]) => [k, { timestamp: new Date(f.at) }])) }),
    getRemoteSet: (m, cb) => setTimeout(() => cb(null, { type: 'remote', entries: Object.fromEntries(Object.entries(store).map(([k, f]) => [k, { timestamp: new Date(f.at) }])) }), 2),
    reconcile: (src, dst, cb) => {
      if (failNext) { failNext = false; return cb(new Error('quota')); }
      for (const k of Object.keys(src.entries)) if (!dst.entries[k] || dst.entries[k].timestamp.getTime() !== src.entries[k].timestamp.getTime()) store[k] = { ...files[k] };
      for (const k of Object.keys(dst.entries)) if (!src.entries[k]) delete store[k];
      cb(null);
    },
    syncfs: (m, populate, cb) => IDBFS.getLocalSet(m, (e, l) => IDBFS.getRemoteSet(m, (e2, r) => IDBFS.reconcile(populate ? r : l, populate ? l : r, cb))),
  };
  snapshotIdbfs({ FS: { filesystems: { IDBFS } } });
  const save = () => new Promise((r) => IDBFS.syncfs({}, false, r));
  const t0 = Date.now() + 10;
  const realNow = Date.now;
  try {
    Date.now = () => t0;
    files['/w/wallet.db'] = { at: t0, data: 'half' };
    files['/w/wallet.db-journal'] = { at: t0, data: 'journal' };
    await save();
    files['/w/wallet.db'] = { at: t0, data: 'whole' };
    delete files['/w/wallet.db-journal'];
    Date.now = () => t0 + 50;
    failNext = true;
    assert.ok(await save(), 'this save fails');
    await save();
  } finally {
    Date.now = realNow;
  }
  assert.deepEqual(store, { '/w/wallet.db': { at: t0, data: 'whole' } });
});
