// A crashed engine thread is treated like an abort (0.2.33): the page locks and shows the problem screen,
// and nothing more is saved, so the copy in IndexedDB from before the crash stays as it was.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ENGINE_THREAD_CRASH, engineBroken, onEngineAbort, guardSyncfs, WalletSession, engineDeadWhy } from '../../src/lib/engine.js';

test('a thread crash line is recognised; ordinary engine lines are not', () => {
  assert.ok(ENGINE_THREAD_CRASH.test('Pthread 0x00974640 sent an error! http://x/vendor/engine/wasm-client.worker.js:1: Uncaught RuntimeError: memory access out of bounds'));
  assert.ok(ENGINE_THREAD_CRASH.test('worker sent an error! x.js:1: boom'));
  assert.ok(!ENGINE_THREAD_CRASH.test('W 2026-12-07.12:00:00.000 [wallet] Pthread 0x1 sent an error! (quoted in a log line)'));
  assert.ok(!ENGINE_THREAD_CRASH.test('I 2026-12-07.12:00:00.000 Rules signature: network=mainnet'));
});

test('once broken: listeners hear it once, and no save reaches IndexedDB', async () => {
  const heard = [];
  onEngineAbort((why) => heard.push(why));
  const writes = [];
  const FS = { syncfs: (populate, cb) => { writes.push(populate); cb(null); } };
  guardSyncfs({ FS }, { confirmWrite: async () => true });
  await new Promise((r) => FS.syncfs(false, r));
  assert.deepEqual(writes, [false], 'saves go through before');

  engineBroken('a wallet engine thread crashed: memory access out of bounds');
  engineBroken('again');
  assert.deepEqual(heard, ['a wallet engine thread crashed: memory access out of bounds']);

  const err = await new Promise((r) => FS.syncfs(false, r));
  assert.match(String(err && err.message), /stopped working/);
  assert.deepEqual(writes, [false], 'nothing saved after');
  let late = null;
  onEngineAbort((why) => (late = why));
  assert.equal(late, 'a wallet engine thread crashed: memory access out of bounds', 'a listener added later hears it at once');
});

test('once broken: no payment, contract transaction or data call reaches the engine (0.2.33 audit)', async () => {
  // Runs after the test above broke the engine (page-wide state, in file order).
  assert.ok(engineDeadWhy());
  const sent = [];
  const client = { subscribe: () => 1, unsubscribe: () => {}, setSyncHandler: () => {}, sendRequest: (r) => sent.push(r), isRunning: () => true, stopWallet: (cb) => cb(), delete: () => {}, exportData: () => {}, exportOwnerKey: () => {} };
  const session = new WalletSession({ FS: { syncfs: (_, cb) => cb() } }, client);
  for (const method of ['tx_send', 'process_invoke_data', 'tx_split', 'wallet_status']) {
    await assert.rejects(session.call(method, {}), (e) => e.code === 'aborted', method);
  }
  await assert.rejects(session.exportOwnerKey('pw'), (e) => e.code === 'aborted');
  await assert.rejects(session.dataCall('exportData', [], 1000), (e) => e.code === 'aborted');
  assert.deepEqual(sent, [], 'the dead engine was sent nothing');
});
