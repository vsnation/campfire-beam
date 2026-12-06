// The key that lets a reloaded tab open the wallet again lives only in the loader's memory (sw.js), is handed out
// once, and is asked for only on a real reload within seconds, inside the auto-lock time (lib/session_resume.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { loadLoader } from './helpers/sw_sandbox.mjs';

async function testPub() {
  const k = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const j = await webcrypto.subtle.exportKey('jwk', k.publicKey);
  return { kty: j.kty, crv: j.crv, x: j.x, y: j.y };
}

const TAB = 'ab'.repeat(16);

function ask(sw, data) {
  return new Promise((resolve) => sw.handlers.message({ data, ports: [{ postMessage: resolve }], waitUntil: () => {} }));
}

test('the loader holds a key in memory, hands it out once, and forgets it on a drop', async () => {
  const sw = await loadLoader({ pub: await testPub(), fetch: async () => new Response('', { status: 404 }) });
  const key = new Uint8Array(32).fill(7).buffer;
  assert.deepEqual(await ask(sw, { type: 'resume-hold', tab: TAB, key, until: Date.now() + 60000 }), { result: 'held' });
  const got = await ask(sw, { type: 'resume-take', tab: TAB });
  assert.equal(got.result, 'ok');
  assert.deepEqual(new Uint8Array(got.key), new Uint8Array(32).fill(7));
  assert.deepEqual(await ask(sw, { type: 'resume-take', tab: TAB }), { result: 'none' }, 'once only');

  await ask(sw, { type: 'resume-hold', tab: TAB, key, until: Date.now() + 60000 });
  assert.deepEqual(await ask(sw, { type: 'resume-drop', tab: TAB }), { result: 'dropped' });
  assert.deepEqual(await ask(sw, { type: 'resume-take', tab: TAB }), { result: 'none' });

  await ask(sw, { type: 'resume-hold', tab: TAB, key, until: Date.now() - 1 });
  assert.deepEqual(await ask(sw, { type: 'resume-take', tab: TAB }), { result: 'none' }, 'past its time');
});

test('the loader refuses anything but a 32-byte key under a well-formed tab, and keeps a few at most', async () => {
  const sw = await loadLoader({ pub: await testPub(), fetch: async () => new Response('', { status: 404 }) });
  const key = new Uint8Array(32).buffer;
  assert.deepEqual(await ask(sw, { type: 'resume-hold', tab: 'nope', key, until: Date.now() + 1000 }), { result: 'refused' });
  assert.deepEqual(await ask(sw, { type: 'resume-hold', tab: TAB, key: new Uint8Array(16).buffer, until: Date.now() + 1000 }), { result: 'refused' });
  assert.deepEqual(await ask(sw, { type: 'resume-hold', tab: TAB, key: 'x'.repeat(32), until: Date.now() + 1000 }), { result: 'refused' });
  const tabs = Array.from({ length: 10 }, (_, i) => i.toString(16).padStart(32, '0'));
  for (const t of tabs) await ask(sw, { type: 'resume-hold', tab: t, key: new Uint8Array(32).buffer, until: Date.now() + 60000 });
  assert.equal((await ask(sw, { type: 'resume-take', tab: tabs[0] })).result, 'none', 'the oldest made way');
  assert.equal((await ask(sw, { type: 'resume-take', tab: tabs[9] })).result, 'ok');
});

// ---------------------------------------------------------------- the page

function pageWith(sw) {
  const store = new Map();
  globalThis.sessionStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  globalThis.MessageChannel = class {
    constructor() {
      this.port1 = { onmessage: null };
      this.port2 = { postMessage: (data) => this.port1.onmessage && this.port1.onmessage({ data }) };
    }
  };
  const controller = { postMessage: (msg, ports) => sw.handlers.message({ data: structuredClone(msg), ports: ports || [], waitUntil: () => {} }) };
  Object.defineProperty(globalThis, 'navigator', { value: { serviceWorker: { controller } }, configurable: true, writable: true });
  return store;
}

test('sealed, then taken on a reload within seconds and within the auto-lock time: the password; once', async () => {
  const sw = await loadLoader({ pub: await testPub(), fetch: async () => new Response('', { status: 404 }) });
  const store = pageWith(sw);
  const R = await import('../../src/lib/session_resume.js');
  const t0 = Date.now();
  await R.sealResume('w1', 'db-secret', { now: t0 });
  const kept = JSON.parse(store.get('beam.resume.v1'));
  assert.ok(!JSON.stringify(kept).includes('db-secret'));
  assert.ok(!('key' in kept), 'no key in the tab');
  store.set('beam.resume.v1', JSON.stringify({ ...kept, leftAt: t0 + 1000 }));
  const got = await R.takeResume('w1', 5 * 60000, t0 + 2000, { reload: true });
  assert.equal(got.dbPass, 'db-secret');
  assert.equal(store.has('beam.resume.v1'), false, 'used once');
  assert.equal(await R.takeResume('w1', 5 * 60000, t0 + 2000, { reload: true }), null);
});

test('refused, and the key forgotten, when: not a reload, left too long ago, idle too long, another wallet', async () => {
  const sw = await loadLoader({ pub: await testPub(), fetch: async () => new Response('', { status: 404 }) });
  const store = pageWith(sw);
  const R = await import('../../src/lib/session_resume.js');
  const cases = [
    ['not a reload', { reload: false }, (v, t) => ({ ...v, leftAt: t + 1000 }), 2000, 'w1'],
    ['left 20 s ago', { reload: true }, (v, t) => ({ ...v, leftAt: t + 1000 }), 21000, 'w1'],
    ['never said it left', { reload: true }, (v) => ({ ...v, leftAt: null }), 2000, 'w1'],
    ['idle 6 minutes', { reload: true }, (v, t) => ({ ...v, activeAt: t - 6 * 60000, leftAt: t + 1000 }), 2000, 'w1'],
    ['asleep 6 minutes', { reload: true }, (v, t) => ({ ...v, hiddenAt: t - 6 * 60000, leftAt: t + 1000 }), 2000, 'w1'],
    ['another wallet', { reload: true }, (v, t) => ({ ...v, leftAt: t + 1000 }), 2000, 'w2'],
  ];
  for (const [why, opts, change, after, wallet] of cases) {
    const t0 = Date.now();
    await R.sealResume('w1', 'db-secret', { now: t0 });
    const v = JSON.parse(store.get('beam.resume.v1'));
    store.set('beam.resume.v1', JSON.stringify(change(v, t0)));
    assert.equal(await R.takeResume(wallet, 5 * 60000, t0 + after, opts), null, why);
    assert.equal((await ask(sw, { type: 'resume-take', tab: v.tab })).result, 'none', `${why}: the loader forgot the key`);
  }
});

test('a lock while sealing wins; a drop forgets both halves', async () => {
  const sw = await loadLoader({ pub: await testPub(), fetch: async () => new Response('', { status: 404 }) });
  const store = pageWith(sw);
  const R = await import('../../src/lib/session_resume.js');
  await R.sealResume('w1', 'db-secret', { still: () => false });
  assert.equal(store.has('beam.resume.v1'), false, 'locked meanwhile: nothing kept');
  await R.sealResume('w1', 'db-secret');
  const v = JSON.parse(store.get('beam.resume.v1'));
  await R.dropResume();
  assert.equal(store.has('beam.resume.v1'), false);
  assert.equal((await ask(sw, { type: 'resume-take', tab: v.tab })).result, 'none');
});

test('a chat comes back as the Messages list: who it was with is not written down', async () => {
  const sw = await loadLoader({ pub: await testPub(), fetch: async () => new Response('', { status: 404 }) });
  const store = pageWith(sw);
  const R = await import('../../src/lib/session_resume.js');
  await R.sealResume('w1', 'db-secret');
  R.noteRoute('chatThread', { pk: 'ab'.repeat(33), name: 'bob' });
  assert.deepEqual(JSON.parse(store.get('beam.resume.v1')).route, { name: 'messages', params: {} });
  R.noteRoute('activity', { from: 'chat' });
  assert.deepEqual(JSON.parse(store.get('beam.resume.v1')).route, { name: 'activity', params: { from: 'chat' } });
  R.noteRoute('review', { amount: 1 });
  assert.equal(JSON.parse(store.get('beam.resume.v1')).route, null, 'a payment under review comes back to Home');
});
