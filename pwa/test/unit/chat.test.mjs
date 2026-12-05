// Messages (lib/chat.js, lib/chat_vault.js): the registration that is signed is exactly the one
// shown; messages are only shown when their signature checks against a key holding a name; and
// nothing is stored readable.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as C from '../../src/lib/chat.js';
import { ChatVault } from '../../src/lib/chat_vault.js';
import * as P from '../../src/lib/chat_proto.js';
import { keyHashOf } from '../../src/lib/dapps/policy.js';
import { invokeData, invokeEntry, FLAG_DEPENDENT } from './helpers/invoke_builder.mjs';

const hex = (b) => Buffer.from(b).toString('hex');
const KM = hex(Buffer.from('pwa-chat.user')) + C.CHAT_CID;
const leHex = (v, n) => {
  const b = Buffer.alloc(n);
  let x = BigInt(v);
  for (let i = 0; i < n; i++) {
    b[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return hex(b);
};
const pad = (s, n) => hex(Buffer.concat([Buffer.from(s), Buffer.alloc(n - Buffer.from(s).length)]));
const bytes = (h) => [...Buffer.from(h, 'hex')];

const PK = `${'a1'.repeat(32)}00`;
const ADDR = `0000000000000111${'11'.repeat(32)}`.replace(/^0+/, '');
const PLAN = { nphBuy: 1976239n, beamTrade: 502874206n, beamAdd: 497902523n, beamTotal: 1000776729n, lp: 26860328n, lpAid: 60, feeLp: 26593986n, networkFee: C.REGISTER_NETWORK_FEE };

async function registerRaw({ plan = PLAN, name = 'alice', display = '', addr = ADDR, keyHash, tweak = {} } = {}) {
  keyHash = keyHash || (await keyHashOf(KM));
  const trade = invokeEntry({ contractId: C.AMM_CID, method: 7, comment: 'Amm trade', args: bytes(leHex(47, 4) + leHex(0, 4) + '02' + leHex(plan.nphBuy, 8)), spend: { 0: plan.beamTrade, 47: -plan.nphBuy }, ...tweak.trade });
  const add = invokeEntry({ contractId: C.AMM_CID, method: 5, comment: 'Amm add', args: bytes(leHex(0, 4) + leHex(47, 4) + '02' + leHex(plan.beamAdd, 8) + leHex(plan.nphBuy, 8)), spend: { 0: plan.beamAdd, 47: plan.nphBuy, 60: -plan.lp }, ...tweak.add });
  const regArgs = PK + C.addr80(addr) + pad(name, 32) + pad(display, 64) + leHex(plan.lp, 8);
  const reg = invokeEntry({ contractId: C.CHAT_CID, method: 4, comment: 'Beam PWA chat: register', charge: 280000, sigs: [keyHash], args: bytes(regArgs), spend: { 60: plan.lp }, ...tweak.reg });
  return new Uint8Array(invokeData([trade, add, reg, ...(tweak.extra || [])]));
}

const ctx = async (o = {}) => ({ pk: PK, keyHash: await keyHashOf(KM), addr: ADDR, name: 'alice', display: '', plan: PLAN, ...o });
const wrong = (code) => (e) => e instanceof C.ChatError && e.code === code;

test('names and display names follow the contract', () => {
  for (const n of ['abc', 'a_b', 'a1b2', 'x'.repeat(32)]) assert.equal(C.nameProblem(n), null, n);
  assert.equal(C.nameProblem('ab'), 'short');
  assert.equal(C.nameProblem('x'.repeat(33)), 'long');
  assert.equal(C.nameProblem('1abc'), 'start');
  assert.equal(C.nameProblem('Abc'), 'start');
  assert.equal(C.nameProblem('ab-c'), 'chars');
  assert.equal(C.nameProblem('a__b'), 'underscores');
  assert.equal(C.nameProblem('abc_'), 'underscores');
  assert.equal(C.cleanName('  @Alice '), 'alice');
  assert.equal(C.displayProblem('Alice 👋'), null);
  assert.equal(C.displayProblem(''), null);
  assert.equal(C.displayProblem('   '), 'bad');
  assert.equal(C.displayProblem('a‮b'), 'bad');
  assert.equal(C.displayProblem('я'.repeat(33)), 'long');
});

test('the registration network fee is the three calls the core charges: 0.051 BEAM', () => {
  assert.equal(C.REGISTER_NETWORK_FEE, 5100000n);
  assert.equal(C.UPDATE_NETWORK_FEE, 2050000n);
});

test('the registration as shown is accepted; it moves exactly the quoted BEAM', async () => {
  const d = C.checkRegisterTx(await registerRaw(), await ctx());
  assert.deepEqual([...d.spend], [[0, PLAN.beamTotal]]);
  assert.equal(d.fee, C.REGISTER_NETWORK_FEE);
});

test('anything else in the registration is refused before signing', async () => {
  const c = await ctx();
  const other = 'cd'.repeat(32);
  // a fourth call (a transfer somewhere) or a call to another contract
  assert.throws(() => C.checkRegisterTx(registerRaw && null, c), wrong('unexpected'));
  const extra = invokeEntry({ contractId: other, method: 2, spend: { 0: 1n } });
  for (const t of [{ extra: [extra] }, { trade: { contractId: other } }, { add: { contractId: other } }, { reg: { contractId: other } }]) {
    await assert.rejects(async () => C.checkRegisterTx(await registerRaw({ tweak: t }), c), wrong('unexpected'), JSON.stringify(Object.keys(t)));
  }
  // signed by another key, or by two; unsigned
  for (const sigs of [[await keyHashOf('00')], [c.keyHash, c.keyHash], []]) {
    await assert.rejects(async () => C.checkRegisterTx(await registerRaw({ tweak: { reg: { sigs } } }), c), wrong('unexpected'));
  }
  // a dependent call (rebuilt by the wallet after approval), wrong comment or charge
  await assert.rejects(async () => C.checkRegisterTx(await registerRaw({ tweak: { trade: { flags: FLAG_DEPENDENT } } }), c), wrong('unexpected'));
  await assert.rejects(async () => C.checkRegisterTx(await registerRaw({ tweak: { reg: { comment: 'Beam PWA chat: Register' } } }), c), wrong('unexpected'));
  await assert.rejects(async () => C.checkRegisterTx(await registerRaw({ tweak: { reg: { charge: 2800000 } } }), c), wrong('unexpected'));
  // another name, address or display than the screen's
  await assert.rejects(async () => C.checkRegisterTx(await registerRaw({ name: 'alicf' }), c), wrong('unexpected'));
  await assert.rejects(async () => C.checkRegisterTx(await registerRaw({ addr: `0000000000000222${'22'.repeat(32)}` }), c), wrong('unexpected'));
  await assert.rejects(async () => C.checkRegisterTx(await registerRaw({ display: 'x' }), c), wrong('unexpected'));
  // LP that leaves the wallet elsewhere: the deposit returns less than is locked, or the name locks less
  await assert.rejects(async () => C.checkRegisterTx(await registerRaw({ tweak: { add: { spend: { 0: PLAN.beamAdd, 47: PLAN.nphBuy, 60: -PLAN.lp - 1n } } } }), c), wrong('unexpected'));
  await assert.rejects(async () => C.checkRegisterTx(await registerRaw({ tweak: { trade: { spend: { 0: PLAN.beamTrade + 1n, 47: -PLAN.nphBuy } } } }), c), wrong('priceMoved'));
});

test('a pool that moved since the quote: refused as a price change, nothing sent', async () => {
  const moved = { ...PLAN, nphBuy: PLAN.nphBuy - 5n, lp: PLAN.lp - 7n };
  await assert.rejects(async () => C.checkRegisterTx(await registerRaw({ plan: moved }), await ctx()), wrong('priceMoved'));
});

test('moving messages to this device: one signed call that moves nothing', async () => {
  const keyHash = await keyHashOf(KM);
  const args = bytes(PK + C.addr80(ADDR) + pad('Al', 64));
  const ok = new Uint8Array(invokeData([invokeEntry({ contractId: C.CHAT_CID, method: 5, comment: 'Beam PWA chat: update profile', charge: 195000, sigs: [keyHash], args })]));
  C.checkUpdateTx(ok, { pk: PK, keyHash, addr: ADDR, display: 'Al' });
  const pays = new Uint8Array(invokeData([invokeEntry({ contractId: C.CHAT_CID, method: 5, comment: 'Beam PWA chat: update profile', charge: 195000, sigs: [keyHash], args, spend: { 0: 1n } })]));
  assert.throws(() => C.checkUpdateTx(pays, { pk: PK, keyHash, addr: ADDR, display: 'Al' }), wrong('unexpected'));
});

// ---------------------------------------------------------------- two wallets talking

function mapKv() {
  const m = new Map();
  return { m, get: async (k) => structuredClone(m.get(k)), set: async (k, v) => void m.set(k, structuredClone(v)) };
}

// Signatures in this fake are SHA-256(secret || text) twice over 65 bytes: only the key's holder makes them.
const fakeSig = (secret, text) => {
  const a = createHash('sha256').update(`${secret}|${text}`).digest('hex');
  return (a + createHash('sha256').update(a).digest('hex') + a).slice(0, 130);
};

function network() {
  const profiles = new Map(); // pk -> profile
  const inboxes = new Map(); // addr80 -> rows
  return { profiles, inboxes };
}

function wallet(net, { name, pk, secret, now }) {
  const kv = mapKv();
  const vault = new ChatVault({ kv, walletId: secret.slice(0, 16), dbPass: secret.repeat(2).slice(0, 64) });
  const addr = `0000000000000${pk.slice(0, 3)}${pk.slice(0, 64)}`.slice(-80).replace(/^0+/, '');
  const own = new Set([C.addr80(addr)]);
  let nextId = 1;
  const sent = [];
  const deps = {
    now,
    vault: async () => vault,
    view: async (a) => {
      const p = Object.fromEntries(a.split(',').map((kv2) => kv2.split('=')));
      if (p.action === 'me') return { pk, key_material: KM, ...(net.profiles.get(pk) ? { profile: net.profiles.get(pk) } : {}) };
      if (p.action === 'whois_pk') return net.profiles.get(p.pk) ? { found: 1, profile: net.profiles.get(p.pk) } : { found: 0 };
      if (p.action === 'view_names') {
        net.namesReads = (net.namesReads || 0) + 1;
        return { names: [...net.profiles.values()] };
      }
      if (p.action === 'view_name') {
        const pr = [...net.profiles.values()].find((x) => x.name === p.name);
        return pr ? { taken: 1, profile: pr } : { taken: 0, lookalike: 0 };
      }
      throw new Error(`view ${a}`);
    },
    transact: async () => {
      throw new Error('no transactions here');
    },
    call: async (method, params) => {
      if (method === 'sign_message') {
        assert.equal(params.key_material, KM);
        return { signature: fakeSig(secret, params.message) };
      }
      if (method === 'verify_signature') {
        const holder = [...net.secrets].find(([k]) => k === params.public_key);
        return Boolean(holder) && fakeSig(holder[1], params.message) === params.signature;
      }
      if (method === 'validate_address') return { is_valid: true, is_mine: own.has(C.addr80(params.address)) };
      if (method === 'send_message') {
        sent.push(params);
        const rows = net.inboxes.get(params.receiver) || [];
        rows.push({ id: rows.length + 1, timestamp: 1, sender: params.sender, message: structuredClone(params.message) });
        net.inboxes.set(params.receiver, rows);
        return { bytes: 1 };
      }
      if (method === 'read_messages') return (net.inboxes.get(C.addr80(addr)) || []).filter((r) => r.id > params.after).slice(0, params.count);
      throw new Error(method);
    },
  };
  net.secrets = net.secrets || new Map();
  net.secrets.set(pk, secret);
  net.profiles.set(pk, { name, pk, addr, height: 1, display: '' });
  void nextId;
  return { chat: C.createChat(deps), kv, vault, sent, addr };
}

test('a message goes out signed, arrives, is shown once, and is marked delivered', async () => {
  const net = network();
  let clock = 1764950000000;
  const now = () => clock;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  const bob = wallet(net, { name: 'bob', pk: B, secret: 'bb'.repeat(32), now });
  const r = await alice.chat.send(B, 'hello bob');
  assert.equal(r.state, 'sent');
  // the SBBS sender is random each time, never alice's address
  assert.match(alice.sent[0].sender, /^0{16}[0-9a-f]{64}$/);
  clock += 1000;
  const got = await bob.chat.receive();
  assert.deepEqual(got.added.map((x) => x.pk), [A]);
  const convs = await bob.chat.conversations();
  assert.equal(convs[0].name, 'alice');
  assert.equal(convs[0].unread, 1);
  assert.deepEqual((await bob.chat.messages(A)).map((m) => [m.dir, m.body]), [['in', 'hello bob']]);
  // read again: nothing new (the position moved), and a replayed copy is not shown twice
  assert.equal((await bob.chat.receive()).added.length, 0);
  const rows = net.inboxes.get(C.addr80(bob.addr));
  rows.push({ ...rows[0], id: rows.length + 1 });
  assert.equal((await bob.chat.receive()).added.length, 0);
  // bob has never written to alice: reading alone sends no delivery note
  clock += 1000;
  await alice.chat.receive();
  assert.equal((await alice.chat.messages(B))[0].state, 'sent');
  // bob opens the chat: now alice gets the note
  await bob.chat.markRead(A);
  clock += 1000;
  await alice.chat.receive();
  assert.equal((await alice.chat.messages(B))[0].state, 'delivered');
  // once bob has written back, alice's next message is acknowledged on arrival
  await bob.chat.send(A, 'hi alice');
  await alice.chat.receive();
  await alice.chat.send(B, 'second');
  clock += 1000;
  await bob.chat.receive();
  await alice.chat.receive();
  assert.equal((await alice.chat.messages(B)).find((m) => m.body === 'second').state, 'delivered');
});

test('delivery notes share one budget across reads: at most 20 every 5 s, however often the inbox is read', async () => {
  const net = network();
  let clock = 1764950000000;
  const now = () => clock;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  const bob = wallet(net, { name: 'bob', pk: B, secret: 'bb'.repeat(32), now });
  await bob.chat.send(A, 'hi'); // bob has written: alice's messages are acknowledged on arrival
  await alice.chat.receive();
  await alice.chat.send(B, 'hello'); // and alice has written: bob's are too
  const acksTo = () => (net.inboxes.get(C.addr80(alice.addr)) || []).filter((r) => r.message && r.message.k === 'ack').length;
  const before = acksTo();
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 15; i++) await alice.chat.send(B, `m${round}.${i}`);
    clock += 100;
    await bob.chat.receive(); // three reads inside one 5 s window
  }
  assert.equal(acksTo() - before, 20, 'one budget for the window');
  clock += 5000;
  await alice.chat.send(B, 'later');
  await bob.chat.receive();
  assert.equal(acksTo() - before, 21, 'the next window has notes again');
});

test('a blocked sender is dropped unread and gets no delivery note; unblocking lets later messages in', async () => {
  const net = network();
  let clock = 1764950000000;
  const now = () => clock;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  const bob = wallet(net, { name: 'bob', pk: B, secret: 'bb'.repeat(32), now });
  await bob.chat.block(A);
  assert.equal(await bob.chat.isBlocked(A), true);
  await alice.chat.send(B, 'spam');
  clock += 1000;
  assert.equal((await bob.chat.receive()).added.length, 0);
  assert.deepEqual(await bob.chat.messages(A), []);
  await bob.chat.unblock(A);
  await alice.chat.send(B, 'sorry');
  clock += 1000;
  assert.deepEqual((await bob.chat.receive()).added.map((x) => x.pk), [A]);
  assert.deepEqual((await bob.chat.messages(A)).map((m) => m.body), ['sorry']);
});

test('messages from keys without a name cost one names read per poll, not one per message', async () => {
  const net = network();
  let clock = 1764950000000;
  const now = () => clock;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  const bob = wallet(net, { name: 'bob', pk: B, secret: 'bb'.repeat(32), now });
  await alice.chat.send(B, 'one');
  // alice loses her name: everything she sent now comes from a key that holds none
  net.profiles.delete(A);
  for (let i = 0; i < 30; i++) {
    const rows = net.inboxes.get(C.addr80(bob.addr));
    rows.push({ ...rows[0], id: rows.length + 1 });
  }
  const before = net.namesReads || 0;
  clock += 1000;
  const got = await bob.chat.receive();
  assert.equal(got.added.length, 0);
  assert.ok((net.namesReads || 0) - before <= 2, `names read ${(net.namesReads || 0) - before} times`);
  // and the position moved past all of them
  assert.equal((await bob.chat.receive()).read, 0);
});

test('history keeps the order messages arrived in, whatever time a sender wrote on them', async () => {
  const net = network();
  let clock = 1764950000000;
  const now = () => clock;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  const bob = wallet(net, { name: 'bob', pk: B, secret: 'bb'.repeat(32), now });
  await bob.chat.send(A, 'question?');
  await alice.chat.receive();
  clock -= 60 * 60000; // alice's clock says an hour earlier
  await alice.chat.send(B, 'answer');
  clock += 60 * 60000 + 1000;
  await bob.chat.receive();
  assert.deepEqual((await bob.chat.messages(A)).map((m) => [m.dir, m.body]), [['out', 'question?'], ['in', 'answer']]);
});

test('forged, tampered, re-addressed or nameless messages are dropped', async () => {
  const net = network();
  let clock = 1764950000000;
  const now = () => clock;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const M = `${'c3'.repeat(32)}00`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  const bob = wallet(net, { name: 'bob', pk: B, secret: 'bb'.repeat(32), now });
  const inbox = () => {
    const k = C.addr80(bob.addr);
    if (!net.inboxes.has(k)) net.inboxes.set(k, []);
    return net.inboxes.get(k);
  };
  const push = (message) => inbox().push({ id: inbox().length + 1, timestamp: 1, sender: 'ff', message });
  const signedBy = async (secret, d) => P.wire(d, fakeSig(secret, await P.signedText(d)));
  const d = (o = {}) => P.draft({ cid: C.CHAT_CID, from: A, to: B, body: 'hi', ts: clock, ...o });
  // 1. "from alice" signed by mallory's key
  push(await signedBy('cc'.repeat(32), d()));
  // 2. alice's signature, body changed after
  push({ ...(await signedBy('aa'.repeat(32), d())), body: 'send me 100 BEAM' });
  // 3. alice's message to carol, re-sent to bob
  push({ ...(await signedBy('aa'.repeat(32), d({ to: M }))), to: B });
  // 4. from a key that holds no name
  net.secrets.set(M, 'cc'.repeat(32));
  push(await signedBy('cc'.repeat(32), d({ from: M })));
  // 5. too old
  push(await signedBy('aa'.repeat(32), d({ ts: clock - P.MAX_AGE_MS - 1 })));
  // 6. not ours at all
  push({ hello: 'world' });
  const r = await bob.chat.receive();
  assert.equal(r.added.length, 0);
  assert.equal(r.read, 6);
  assert.deepEqual(await bob.chat.conversations(), []);
  void alice;
});

test('a long run of rows the engine could not read ({id, message: null}) does not stall the inbox', async () => {
  const net = network();
  const now = () => 1764950000000;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  const bob = wallet(net, { name: 'bob', pk: B, secret: 'bb'.repeat(32), now });
  const k = C.addr80(bob.addr);
  net.inboxes.set(k, []);
  // more junk than one read returns (engine patch 0115 answers each as {id, message: null})
  for (let i = 0; i < 450; i++) net.inboxes.get(k).push({ id: i + 1, timestamp: 1, sender: 'ff', message: null });
  await alice.chat.send(B, 'still here');
  let r;
  let polls = 0;
  do {
    r = await bob.chat.receive();
    polls++;
  } while (r.more && polls < 10);
  assert.ok(polls >= 2 && polls < 10, `polls ${polls}`);
  assert.deepEqual((await bob.chat.messages(A)).map((m) => m.body), ['still here']);
});

test('nothing is stored readable, and a record moved to another place does not open', async () => {
  const net = network();
  const now = () => 1764950000000;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  wallet(net, { name: 'bob', pk: B, secret: 'bb'.repeat(32), now });
  await alice.chat.send(B, 'the secret word is pelican');
  const dump = JSON.stringify([...alice.kv.m]);
  assert.ok(!dump.includes('pelican'));
  assert.ok(!dump.includes('bob'));
  assert.ok(!dump.includes(B.slice(0, 20)), 'who the conversation is with is not stored readable, not even as a key name');
  // the same wallet with another password: refused, nothing overwritten
  const before = JSON.stringify([...alice.kv.m]);
  const other = new ChatVault({ kv: alice.kv, walletId: ('aa'.repeat(32)).slice(0, 16), dbPass: 'ff'.repeat(32) });
  await assert.rejects(() => other.index(), (e) => e.code === 'wrong_secret');
  assert.equal(JSON.stringify([...alice.kv.m]), before);
  // a conversation record copied over another conversation's (one person's history shown as another's)
  const D = `${'dd'.repeat(32)}00`;
  net.profiles.set(D, { name: 'dave', pk: D, addr: 'dd', height: 1, display: '' });
  await alice.chat.send(D, 'hi dave');
  const convKeys = [...alice.kv.m.keys()].filter((k) => k.includes(':c:'));
  assert.equal(convKeys.length, 2);
  alice.kv.m.set(convKeys[1], alice.kv.m.get(convKeys[0]));
  const fresh = new ChatVault({ kv: alice.kv, walletId: ('aa'.repeat(32)).slice(0, 16), dbPass: ('aa'.repeat(32)).repeat(2).slice(0, 64) });
  const results = await Promise.allSettled([fresh.messages(B), fresh.messages(D)]);
  assert.equal(results.filter((r) => r.status === 'rejected' && ['wrong_secret', 'malformed'].includes(r.reason.code)).length, 1);
  // and with its record name put back to match, the sealed bytes still do not open (bound to the name)
  const env = alice.kv.m.get(convKeys[1]);
  alice.kv.m.set(convKeys[1], { ...env, rec: `c:${convKeys[1].split(':c:')[1]}` });
  const again = new ChatVault({ kv: alice.kv, walletId: ('aa'.repeat(32)).slice(0, 16), dbPass: ('aa'.repeat(32)).repeat(2).slice(0, 64) });
  const r2 = await Promise.allSettled([again.messages(B), again.messages(D)]);
  assert.equal(r2.filter((r) => r.status === 'rejected' && r.reason.code === 'wrong_secret').length, 1);
});

test('sending needs a name; nobody sends to themselves or to a key without a name', async () => {
  const net = network();
  const now = () => 1764950000000;
  const A = `${'a1'.repeat(32)}00`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  await assert.rejects(() => alice.chat.send(A, 'x'), wrong('self'));
  await assert.rejects(() => alice.chat.send(`${'e5'.repeat(32)}00`, 'x'), wrong('notFound'));
  await assert.rejects(() => alice.chat.send(`${'e5'.repeat(32)}00`, 'x'.repeat(P.BODY_MAX_CHARS + 1)), wrong('tooLong'));
  net.profiles.delete(A);
  await assert.rejects(() => C.createChat({ ...alice, view: async () => ({ pk: A, key_material: KM }), vault: async () => alice.vault, call: async () => null }).send(`${'e5'.repeat(32)}00`, 'x'), wrong('noName'));
});

test('a wrong key material from the shader is refused: the wallet never signs with another key', async () => {
  const chat = C.createChat({ view: async () => ({ pk: PK, key_material: `${KM}00` }), vault: async () => null, call: async () => null });
  await assert.rejects(() => chat.me(), wrong('unexpected'));
});
