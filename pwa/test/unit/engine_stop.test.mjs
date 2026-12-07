// Engine.stop() (0.2.33 audit): the embind client is deleted only when the engine confirmed its stop. One
// that did not is kept (its wallet thread may still read it) and no second engine may start beside it in
// this page. A slow stop is not a crash: no problem screen (no abort), saves go on. Its own file: the
// start block is page-wide state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { WalletSession, onEngineAbort, engineStartBlockedWhy } from '../../src/lib/engine.js';

function fakeClient(over = {}) {
  return { subscribe: () => 1, unsubscribe: () => {}, setSyncHandler: () => {}, sendRequest: () => {}, isRunning: () => true, stopWallet: (cb) => cb(), delete: () => {}, ...over };
}

test('engine wrapper: stop() deletes the client only when the engine confirmed its stop (wasm patch 0121 audit)', async (t) => {
  const heard = [];
  onEngineAbort((why) => heard.push(why));
  const fs = { syncfs: (_, cb) => cb() };
  let deleted = 0;
  const clean = new WalletSession({ FS: fs }, fakeClient({ delete: () => deleted++ }));
  await clean.stop();
  assert.equal(deleted, 1, 'a confirmed stop releases the client');

  deleted = 0;
  t.mock.method(console, 'warn', () => {});
  const throws = new WalletSession({ FS: fs }, fakeClient({ stopWallet: () => { throw new Error('embind'); }, delete: () => deleted++ }));
  await throws.stop();
  assert.equal(deleted, 0, 'a stop that failed leaves the client alone: its wallet thread may still use it');

  assert.equal(throws.client, null);
  assert.deepEqual(heard, [], 'a slow stop is not a crash: no problem screen');
  assert.equal(engineStartBlockedWhy(), 'the wallet engine did not stop', 'but no new engine starts beside it in this page');
});

