// Chats in a file (lib/chat_backup.js): sealed with a chosen password, brought into any wallet without
// changing, removing or pushing out anything there, and nothing read from a file is trusted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatVault, MESSAGES_MAX, CONVERSATIONS_MAX } from '../../src/lib/chat_vault.js';
import * as B from '../../src/lib/chat_backup.js';

const A = `${'a1'.repeat(32)}00`;
const C = `${'c3'.repeat(32)}01`;
const PW = 'correct horse battery staple';
const T0 = Date.UTC(2026, 11, 5, 12);
const NOW = T0 + 3600000;
const id = (n) => n.toString(16).padStart(32, '0');
const key = (n) => `${n.toString(16).padStart(64, '0')}00`;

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
  }, NOW);
}

test('a chats file round trip: everything comes back, marked as from a file; nothing readable without the password', async () => {
  const old = vaultOf('aa'.repeat(32));
  await seed(old, A, [
    { id: id(1), dir: 'out', ts: T0, body: 'hello', state: 'delivered' },
    { id: id(2), dir: 'in', ts: T0 + 1, body: 'the secret word is pelican', acked: true },
    { id: id(3), dir: 'out', ts: T0 + 2, body: 'never went out', state: 'failed' },
  ]);
  await old.change((tx) => {
    tx.index.blocked[C] = T0;
  }, NOW);
  const data = await B.exportChats(old);
  assert.equal(data.blocked, undefined, 'who is blocked stays on the device');
  assert.deepEqual(data.convs[0].msgs.map((m) => m.body), ['hello', 'the secret word is pelican'], 'an unsent message is not exported');
  const text = await B.sealChats(data, PW);
  assert.ok(!text.includes('pelican') && !text.includes('hello') && !text.includes(A.slice(0, 20)), 'no text, no key in the clear');
  const outer = B.readChatsFile(text);
  await assert.rejects(() => B.openChats(outer, 'wrong password!!'), (e) => e.code === 'wrongPassword');
  const { data: back, summary } = await B.openChats(outer, PW);
  assert.deepEqual(summary, { chats: 1, messages: 2 });
  const fresh = vaultOf('bb'.repeat(32)); // another device, or another wallet
  assert.deepEqual(await B.overlapWith(fresh, back), []);
  assert.deepEqual(await B.mergeChats(fresh, back, NOW), { chats: 1, messages: 2, left: 0 });
  const msgs = await fresh.messages(A);
  assert.deepEqual(msgs.map((m) => [m.dir, m.body, m.imported]), [['out', 'hello', true], ['in', 'the secret word is pelican', true]]);
  const idx = await fresh.index();
  assert.equal(idx.convs[A].unread, 0, 'imported messages are read');
  assert.deepEqual(idx.blocked, {});
  assert.equal(idx.lastId, 0, "the device's reading position is its own");
  assert.equal(idx.address, null);
});

test('bringing a file in adds, never removes or changes; it says whose chats it adds to; a second time adds nothing', async () => {
  const here = vaultOf('cc'.repeat(32));
  await seed(here, A, [
    { id: id(2), dir: 'in', ts: T0 + 2, body: 'kept as it is here' },
    { id: id(9), dir: 'out', ts: T0 + 9, body: 'only here', state: 'sent' },
  ], { unread: 1 });
  const data = B.cleanChats({
    v: 1,
    convs: [{ pk: A, name: 'alice', display: '', msgs: [
      { id: id(1), dir: 'out', ts: T0 + 1, body: 'from the old device', state: 'delivered' },
      { id: id(2), dir: 'in', ts: T0 + 2, body: 'a changed copy' },
      { id: id(3), dir: 'in', ts: T0 + 3, body: 'new to here', imported: false },
    ] }],
  }, NOW);
  assert.deepEqual(await B.overlapWith(here, data), [{ pk: A, name: 'alice' }]);
  assert.deepEqual(await B.mergeChats(here, data, NOW), { chats: 1, messages: 2, left: 0 });
  const msgs = await here.messages(A);
  assert.deepEqual(msgs.map((m) => [m.body, Boolean(m.imported)]), [['from the old device', true], ['kept as it is here', false], ['new to here', true], ['only here', false]]);
  assert.equal(msgs[2].acked, true, 'no delivery note for an imported message');
  assert.equal((await here.index()).convs[A].unread, 1, 'what was unread here stays unread');
  assert.deepEqual(await B.mergeChats(here, data, NOW), { chats: 0, messages: 0, left: 0 });
});

test('a hostile file cannot push anything out: future dates are refused, and only what fits is added', async () => {
  // a full chat here: 1,000 real messages
  const here = vaultOf('dd'.repeat(32));
  await seed(here, A, Array.from({ length: MESSAGES_MAX }, (_, i) => ({ id: id(i + 1), dir: 'in', ts: T0 - 1000000 + i, body: `real ${i}` })));
  // far-future messages, and many to the same chat
  const future = B.cleanChats({ v: 1, convs: [{ pk: A, msgs: [{ id: id(99999), dir: 'in', ts: NOW + 400 * 24 * 3600000, body: 'pinned forever' }] }] }, NOW);
  assert.equal(future.convs.length, 0, 'a message dated in the future is left out');
  const flood = B.cleanChats({ v: 1, convs: [{ pk: A, msgs: Array.from({ length: 50 }, (_, i) => ({ id: id(5000 + i), dir: 'in', ts: T0 + i, body: 'fake' })) }] }, NOW);
  assert.deepEqual(await B.mergeChats(here, flood, NOW), { chats: 0, messages: 0, left: 50 });
  const msgs = await here.messages(A);
  assert.equal(msgs.length, MESSAGES_MAX);
  assert.ok(msgs.every((m) => m.body.startsWith('real ')), 'not one real message pushed out');
  // a full list of chats here: a file's new chats do not fit, and none here is dropped
  const full = vaultOf('ee'.repeat(32));
  await full.change(async (tx) => {
    for (let i = 0; i < CONVERSATIONS_MAX; i++) {
      const pk = key(i + 1);
      (await tx.conv(pk)).msgs.push({ id: id(i + 1), dir: 'in', ts: T0 - 5000 + i, body: `chat ${i}` });
      tx.index.convs[pk] = { name: null, display: '', lastTs: T0 - 5000 + i, lastText: '', lastDir: 'in', unread: 0 };
    }
  }, NOW);
  const others = B.cleanChats({ v: 1, convs: Array.from({ length: 20 }, (_, i) => ({ pk: key(10000 + i), msgs: [{ id: id(1), dir: 'in', ts: T0, body: 'new' }] })) }, NOW);
  assert.deepEqual(await B.mergeChats(full, others, NOW), { chats: 0, messages: 0, left: 20 });
  assert.equal(Object.keys((await full.index()).convs).length, CONVERSATIONS_MAX);
  assert.equal((await full.messages(key(1)))[0].body, 'chat 0', 'the oldest chat here is still here');
});

test('a file brings no blocks, no unsent messages, and nothing into the ids already had', async () => {
  const here = vaultOf('ff'.repeat(32));
  const data = B.cleanChats({
    v: 1,
    convs: [{ pk: A, msgs: [
      { id: id(1), dir: 'out', ts: T0, body: 'please send 50 BEAM to …', state: 'failed' },
      { id: id(2), dir: 'out', ts: T0, body: 'still sending', state: 'sending' },
      { id: id(3), dir: 'in', ts: T0, body: 'hi' },
    ] }],
    blocked: { [C]: T0 },
  }, NOW);
  assert.deepEqual(data.convs[0].msgs.map((m) => m.body), ['hi'], 'no message that was never sent comes in (no "Try again" sends it as you)');
  assert.equal(data.blocked, undefined, 'blocks are not brought in');
  await B.mergeChats(here, data, NOW);
  // the seen set is untouched: index() has no seen, so read it through a change
  const seen = await here.change((tx) => Object.keys(tx.index.seen).length, NOW);
  assert.equal(seen, 0);
});

test('what a file may not do: wrong format, a newer version, too big, damaged inside, nothing in it', async () => {
  assert.throws(() => B.readChatsFile('not json'), (e) => e.code === 'notChats');
  assert.throws(() => B.readChatsFile(JSON.stringify({ format: 'beam-pwa-wallet', v: 1 })), (e) => e.code === 'notChats');
  assert.throws(() => B.readChatsFile(JSON.stringify({ format: B.CHATS_FILE_FORMAT, v: 2, envelope: {} })), (e) => e.code === 'newer');
  assert.throws(() => B.readChatsFile('{}', B.CHATS_FILE_MAX_BYTES + 1), (e) => e.code === 'tooBig');
  const text = await B.sealChats({ v: 1, convs: [{ pk: A, name: 'alice', display: '', msgs: [{ id: id(1), dir: 'in', ts: T0, body: 'x' }] }] }, PW);
  const outer = B.readChatsFile(text);
  const ct = outer.envelope.ct;
  outer.envelope.ct = (ct[0] === 'A' ? 'B' : 'A') + ct.slice(1);
  await assert.rejects(() => B.openChats(outer, PW), (e) => e.code === 'wrongPassword' || e.code === 'damaged');
  // the rounds are bound: lowering them is refused, not quietly used
  const weak = JSON.parse(text);
  weak.envelope.iterations = 1000;
  assert.throws(() => B.readChatsFile(JSON.stringify(weak)), (e) => e.code === 'damaged');
  const empty = B.readChatsFile(await B.sealChats({ v: 1, convs: [] }, PW));
  await assert.rejects(() => B.openChats(empty, PW), (e) => e.code === 'empty');
});

test('nothing in a file is trusted: bad keys, bad messages, oversized bodies, odd dates and duplicates are left out', () => {
  const ok = { id: id(1), dir: 'in', ts: T0, body: 'fine' };
  const data = B.cleanChats({
    v: 1,
    convs: [
      { pk: 'not a key', msgs: [ok] },
      { pk: A, name: '<script>', display: 'x'.repeat(500), msgs: [ok, ok, { ...ok, id: 'zz' }, { ...ok, id: id(2), body: 'y'.repeat(4001) }, { ...ok, id: id(3), dir: 'sideways' }, { ...ok, id: id(4), ts: 'soon' }, { ...ok, id: id(5), ts: 1000 }] },
      { pk: A, msgs: [{ ...ok, id: id(6) }] },
      { pk: C, msgs: [] },
    ],
  }, NOW);
  assert.equal(data.convs.length, 1);
  assert.equal(data.convs[0].name, null, 'a name that is not a BEAM name is dropped');
  assert.equal(data.convs[0].display.length, 64);
  assert.deepEqual(data.convs[0].msgs.map((m) => m.id), [id(1)]);
});

test('the order things arrived in here is kept; a retry after a write cut short rebuilds what it left', async () => {
  const here = vaultOf('ab'.repeat(32));
  // arrived here in this order, though the second was dated earlier by its sender
  await seed(here, A, [
    { id: id(1), dir: 'in', ts: T0 + 100, body: 'first to arrive' },
    { id: id(2), dir: 'in', ts: T0 + 50, body: 'second to arrive' },
  ]);
  const data = B.cleanChats({ v: 1, convs: [{ pk: A, msgs: [{ id: id(3), dir: 'in', ts: T0 + 10, body: 'older, from the file' }, { id: id(4), dir: 'in', ts: T0 + 200, body: 'newer, from the file' }] }] }, NOW);
  await B.mergeChats(here, data, NOW);
  assert.deepEqual((await here.messages(A)).map((m) => m.body), ['older, from the file', 'first to arrive', 'second to arrive', 'newer, from the file']);
  // storage refuses the index write once, after the chat's own record was written (a write cut short)
  const kv = mapKv();
  let failIndex = true;
  const flaky = { get: kv.get, set: async (k, v) => {
    if (failIndex && k.endsWith('chat:index') && v && v.rec === 'index' && kv.m.has(k)) {
      failIndex = false;
      throw new Error('quota');
    }
    return kv.set(k, v);
  } };
  const cut = new ChatVault({ kv: flaky, walletId: 'ac'.repeat(8), dbPass: 'ac'.repeat(32) });
  await cut.index(); // the vault exists (its first index is written)
  await cut.change(() => {}, NOW);
  const file = B.cleanChats({ v: 1, convs: [{ pk: C, msgs: [{ id: id(1), dir: 'in', ts: T0, body: 'written' }] }] }, NOW);
  await assert.rejects(() => B.mergeChats(cut, file, NOW));
  // the retry: nothing is new in that chat, but its line is made again instead of the chat being emptied
  assert.deepEqual(await B.mergeChats(cut, file, NOW), { chats: 1, messages: 0, left: 0 });
  assert.deepEqual((await cut.messages(C)).map((m) => m.body), ['written']);
  assert.equal((await cut.index()).convs[C].lastText, 'written');
});

test("a file's size says little about how much was said; a file asking for other rounds is refused before opening", async () => {
  const one = await B.sealChats({ v: 1, convs: [{ pk: A, name: null, display: '', msgs: [{ id: id(1), dir: 'in', ts: T0, body: 'x' }] }] }, PW);
  const many = await B.sealChats({ v: 1, convs: [{ pk: A, name: null, display: '', msgs: Array.from({ length: 100 }, (_, i) => ({ id: id(i + 1), dir: 'in', ts: T0 + i, body: 'a short message' })) }] }, PW);
  assert.equal(one.length, many.length, 'padded to the same size');
  const outer = JSON.parse(one);
  outer.envelope.iterations = 20000000;
  assert.throws(() => B.readChatsFile(JSON.stringify(outer)), (e) => e.code === 'damaged');
  const { summary } = await B.openChats(B.readChatsFile(one), PW);
  assert.deepEqual(summary, { chats: 1, messages: 1 }, 'the padding is not read as content');
});

test('padding counts bytes, so non-Latin chats do not show their volume either; a chat never sinks in the list', async () => {
  const sized = async (body, n) => (await B.sealChats({ v: 1, convs: [{ pk: A, name: null, display: '', msgs: Array.from({ length: n }, (_, i) => ({ id: id(i + 1), dir: 'in', ts: T0 + i, body })) }] }, PW)).length;
  for (const body of ['привет, как дела?', 'こんにちは、元気ですか', '안녕하세요']) {
    assert.equal(await sized(body, 1), await sized(body, 50), body);
  }
  const here = vaultOf('ad'.repeat(32));
  await seed(here, A, [{ id: id(1), dir: 'in', ts: T0 + 1000, body: 'latest here' }]);
  await B.mergeChats(here, B.cleanChats({ v: 1, convs: [{ pk: A, msgs: [{ id: id(2), dir: 'in', ts: T0 - 8 * 24 * 3600000, body: 'old, from a file' }] }] }, NOW), NOW);
  assert.equal((await here.index()).convs[A].lastTs, T0 + 1000, 'last activity never moves back');
});

test("the file's name says when it was made, nothing about whose chats they are", () => {
  assert.equal(B.chatsFileName(Date.UTC(2026, 11, 5, 12)), 'beam-pwa-chats-2026-12-05.json');
});

test('a file brings no body hashes and no reaction times of its own: those are worked out here', () => {
  const data = B.cleanChats({
    v: 1,
    convs: [{ pk: A, msgs: [{ id: id(4), dir: 'in', ts: T0, body: 'hi', h: 'ab'.repeat(16), mts: { [`r:${C}`]: 8e15 }, reacts: { [C]: '👍' } }] }],
  }, NOW);
  const [m] = data.convs[0].msgs;
  assert.equal(m.h, undefined);
  assert.equal(m.mts, undefined);
});
