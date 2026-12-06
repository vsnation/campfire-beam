// "Also ask the public copies" off (Settings): a check asks this app's address and the address the
// person added, and nothing else: no request reaches GitHub or jsDelivr (a reported privacy problem:
// someone who installed from a copy of their choosing still saw the built-in copies asked).
// The loader's own code (sw.js, assembled as the build assembles it) runs in the sandbox.
import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { loadLoader } from './helpers/sw_sandbox.mjs';
import { BUILTIN_SOURCES } from '../../src/lib/update_sources.js';

async function testPub() {
  const k = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const j = await webcrypto.subtle.exportKey('jwk', k.publicKey);
  return { kty: j.kty, crv: j.crv, x: j.x, y: j.y };
}

const ADDED = 'https://copy.example/beam/';

async function installed(asked, sources = undefined) {
  const sw = await loadLoader({
    pub: await testPub(),
    fetch: async (url) => {
      asked.push(new URL(String(url)).origin + new URL(String(url)).pathname.replace(/[^/]*$/, ''));
      return new Response('', { status: 404 });
    },
  });
  const current = { version: '0.2.14', cache: 'campfire-0.2.14-1111', files: { 'app.js': 'aa'.repeat(32) }, manifestSha: 'bb'.repeat(32), created: '2026-10-13T00:00:00Z' };
  if (sources) current.sources = sources;
  await sw.writeState({ current, pending: null, staging: null, lastRefusal: null });
  return sw;
}

function ask(sw, data) {
  return new Promise((resolve, reject) => {
    sw.handlers.message({ data, ports: [{ postMessage: (m) => (m && m.progress ? null : resolve(m)) }], waitUntil: (p) => p.catch(reject) });
  });
}

const folders = (asked) => [...new Set(asked)].sort();

test('public copies on (the default): this address, the built-in copies and the added one are asked', async () => {
  const asked = [];
  const sw = await installed(asked);
  const r = await ask(sw, { type: 'check-update', added: [ADDED] });
  assert.equal(r.result, 'unreachable');
  assert.deepEqual(folders(asked), ['https://wallet.example/', ...BUILTIN_SOURCES, ADDED].sort());
});

test('public copies off: only this address and the added one; none of the copies, built in or named by the release', async () => {
  const asked = [];
  const sw = await installed(asked, ['https://mirror.example/one/', 'https://mirror.example/two/']);
  const r = await ask(sw, { type: 'check-update', added: [ADDED], only: true });
  assert.equal(r.result, 'unreachable');
  assert.deepEqual(folders(asked), ['https://wallet.example/', ADDED].sort());
  assert.deepEqual(r.tried.map((x) => x.kind), ['own', 'added']);
});

test('public copies off and no added address: only this address', async () => {
  const asked = [];
  const sw = await installed(asked);
  await ask(sw, { type: 'check-update', added: [], only: true });
  assert.deepEqual(folders(asked), ['https://wallet.example/']);
});

test('only a literal true turns them off (a stray value keeps the default)', async () => {
  const asked = [];
  const sw = await installed(asked);
  await ask(sw, { type: 'check-update', added: [], only: 'yes' });
  assert.deepEqual(folders(asked), ['https://wallet.example/', ...BUILTIN_SOURCES].sort());
});

test('the page: with the copies off it sends only: true, and never asks a loader that cannot leave them out', async () => {
  const prevNav = globalThis.navigator;
  const prevChannel = globalThis.MessageChannel;
  const prevLs = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  globalThis.MessageChannel = class {
    constructor() {
      this.port1 = { onmessage: null };
      this.port2 = { postMessage: (data) => this.port1.onmessage && this.port1.onmessage({ data }) };
    }
  };
  let features = ['discard-update'];
  const sent = [];
  const controller = {
    postMessage(msg, [port]) {
      sent.push(msg);
      port.postMessage(msg.type === 'status' ? { features } : { result: 'none', tried: [] });
    },
  };
  Object.defineProperty(globalThis, 'navigator', { value: { serviceWorker: { controller } }, configurable: true, writable: true });
  try {
    const { updates } = await import('../../src/lib/update.js');
    assert.equal(updates.onlyChosen(), false, 'on unless turned off');
    await updates.check();
    assert.equal(sent.find((m) => m.type === 'check-update').only, false);

    updates.setOnlyChosen(true);
    assert.equal(updates.onlyChosen(), true);
    sent.length = 0;
    const r = await updates.check();
    assert.equal(r.result, 'unreachable');
    assert.deepEqual(sent.map((m) => m.type), ['status'], 'an older loader would ask the copies anyway: it is not asked');

    features = ['discard-update', 'only-chosen'];
    sent.length = 0;
    await updates.check();
    assert.equal(sent.find((m) => m.type === 'check-update').only, true);

    updates.setOnlyChosen(false);
    assert.equal(store.has('campfire-update-only-chosen'), false, 'back on: nothing kept');
  } finally {
    Object.defineProperty(globalThis, 'navigator', { value: prevNav, configurable: true, writable: true });
    globalThis.MessageChannel = prevChannel;
    globalThis.localStorage = prevLs;
  }
});
