// Chats in a file (lib/chat_backup.js): sealed with a chosen password, brought into any wallet without
// changing or removing anything there, and nothing read from a file is trusted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatVault } from '../../src/lib/chat_vault.js';
import * as B from '../../src/lib/chat_backup.js';

const A = `${'a1'.repeat(32)}00`;
const C = `${'c3'.repeat(32)}01`;
const PW = 'correct horse battery staple';
const T0 = 1764950000000;
const id = (n) => n.toString(16).padStart(32, '0');

function mapKv() {
  const m = new Map();
  return { m, get: async (k) => structuredClone(m.get(k)), set: async (k, v) => void m.set(k, structuredClone(v)) };
}
const vaultOf = (secret) => new ChatVault({ kv: mapKv(), walletId: secret.slice(0, 16), dbPass: secret.repeat(2).slice(0, 64) });

async function seed(vault, pk, msgs, extra = {}) {
  await vault.change(async (tx) => {
    const c = await tx.conv(pk);
    c.msgs.push(...msgs);
    const last = msgs[msgs.length - 1];
    tx.index.convs[pk] = { name: 'alice', display: '', lastTs: last.ts, lastText: last.body, lastDir: last.dir, unread: 0, ...extra };
  }, T0);
}

test('a chats file round trip: everything comes back, nothing is readable without the password', async () => {
  const old = vaultOf('aa'.repeat(32));
  await seed(old, A, [
    { id: id(1), dir: 'out', ts: T0, body: 'hello', state: 'delivered' },
    { id: id(2), dir: 'in', ts: T0 + 1, body: 'the secret word is pelican', acked: true },
  ]);
  await old.change((tx) => {
    tx.index.blocked[C] = T0;
  }, T0);
  const text = await B.sealChats(await B.exportChats(old), PW);
  assert.ok(!text.includes('pelican') && !text.includes('hello') && !text.includes(A.slice(0, 20)), 'no text, no key in the clear');
  const outer = B.readChatsFile(text);
  await assert.rejects(() => B.openChats(outer, 'wrong password!!'), (e) => e.code === 'wrongPassword');
  const { data, summary } = await B.openChats(outer, PW);
  assert.deepEqual(summary, { chats: 1, messages: 2 });
  const fresh = vaultOf('bb'.repeat(32)); // another device, or another wallet
  assert.deepEqual(await B.mergeChats(fresh, data, T0 + 5), { chats: 1, messages: 2 });
  assert.deepEqual((await fresh.messages(A)).map((m) => [m.dir, m.body]), [['out', 'hello'], ['in', 'the secret word is pelican']]);
  const idx = await fresh.index();
  assert.equal(idx.convs[A].unread, 0, 'imported messages are read');
  assert.equal(idx.blocked[C], T0, 'blocked stays blocked');
  assert.equal(idx.lastId, 0, "the device's reading position is its own");
  assert.equal(idx.address, null);
});

test('bringing a file in adds, never removes or changes; a second time adds nothing', async () => {
  const here = vaultOf('cc'.repeat(32));
  await seed(here, A, [
    { id: id(2), dir: 'in', ts: T0 + 2, body: 'kept as it is here' },
    { id: id(9), dir: 'out', ts: T0 + 9, body: 'only here', state: 'sent' },
  ], { unread: 1 });
  const data = B.cleanChats({
    v: 1,
    convs: [{ pk: A, name: 'alice', display: '', msgs: [
      { id: id(1), dir: 'out', ts: T0 + 1, body: 'from the old device', state: 'sending' },
      { id: id(2), dir: 'in', ts: T0 + 2, body: 'a changed copy' },
      { id: id(3), dir: 'in', ts: T0 + 3, body: 'new to here' },
    ] }],
    blocked: {},
  });
  assert.deepEqual(await B.mergeChats(here, data, T0 + 10), { chats: 1, messages: 2 });
  const msgs = await here.messages(A);
  assert.deepEqual(msgs.map((m) => m.body), ['from the old device', 'kept as it is here', 'new to here', 'only here'], 'one history, by time');
  assert.equal(msgs[0].state, 'failed', 'a message that was still sending there is not sent from here');
  assert.equal(msgs[2].acked, true, 'no delivery note for an imported message');
  assert.equal((await here.index()).convs[A].unread, 1, 'what was unread here stays unread');
  assert.deepEqual(await B.mergeChats(here, data, T0 + 11), { chats: 0, messages: 0 });
});

test('what a file may not do: wrong format, a newer version, too big, damaged inside, nothing in it', async () => {
  assert.throws(() => B.readChatsFile('not json'), (e) => e.code === 'notChats');
  assert.throws(() => B.readChatsFile(JSON.stringify({ format: 'beam-pwa-wallet', v: 1 })), (e) => e.code === 'notChats');
  assert.throws(() => B.readChatsFile(JSON.stringify({ format: B.CHATS_FILE_FORMAT, v: 2, envelope: {} })), (e) => e.code === 'newer');
  assert.throws(() => B.readChatsFile('{}', B.CHATS_FILE_MAX_BYTES + 1), (e) => e.code === 'tooBig');
  // a sealed envelope whose inside was changed does not open
  const text = await B.sealChats({ v: 1, convs: [{ pk: A, name: 'alice', display: '', msgs: [{ id: id(1), dir: 'in', ts: T0, body: 'x' }] }], blocked: {} }, PW);
  const outer = B.readChatsFile(text);
  const ct = outer.envelope.ct;
  outer.envelope.ct = (ct[0] === 'A' ? 'B' : 'A') + ct.slice(1);
  await assert.rejects(() => B.openChats(outer, PW), (e) => e.code === 'wrongPassword' || e.code === 'damaged');
  // the rounds are bound: lowering them is refused, not quietly used
  const weak = B.readChatsFile(text);
  weak.envelope.iterations = 1000;
  await assert.rejects(() => B.openChats(weak, PW), (e) => e.code === 'damaged');
  const empty = B.readChatsFile(await B.sealChats({ v: 1, convs: [], blocked: {} }, PW));
  await assert.rejects(() => B.openChats(empty, PW), (e) => e.code === 'empty');
});

test('nothing in a file is trusted: bad keys, bad messages, oversized bodies and duplicates are left out', () => {
  const ok = { id: id(1), dir: 'in', ts: T0, body: 'fine' };
  const data = B.cleanChats({
    v: 1,
    convs: [
      { pk: 'not a key', msgs: [ok] },
      { pk: A, name: '<script>', display: 'x'.repeat(500), msgs: [ok, ok, { ...ok, id: 'zz' }, { ...ok, id: id(2), body: 'y'.repeat(4001) }, { ...ok, id: id(3), dir: 'sideways' }, { ...ok, id: id(4), ts: 'soon' }] },
      { pk: A, msgs: [{ ...ok, id: id(5) }] },
      { pk: C, msgs: [] },
    ],
    blocked: { [C]: T0, nope: 1, [A]: 'yesterday' },
  });
  assert.equal(data.convs.length, 1);
  assert.equal(data.convs[0].name, null, 'a name that is not a BEAM name is dropped');
  assert.equal(data.convs[0].display.length, 64);
  assert.deepEqual(data.convs[0].msgs.map((m) => m.id), [id(1)]);
  assert.deepEqual(Object.keys(data.blocked), [C]);
});

test("the file's name says when it was made, nothing about whose chats they are", () => {
  assert.equal(B.chatsFileName(Date.UTC(2026, 11, 5, 12)), 'beam-pwa-chats-2026-12-05.json');
});
