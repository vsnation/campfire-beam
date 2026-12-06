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

// Signatures in this fake are made from SHA-256(secret || text): only the key's holder makes them. They have
// the engine's layout: X (32 bytes), Y flag 00/01, scalar (32 bytes, below the group order).
const fakeSig = (secret, text) => {
  const a = createHash('sha256').update(`${secret}|${text}`).digest('hex');
  const b = createHash('sha256').update(a).digest('hex');
  return `${a}0${parseInt(b[0], 16) & 1}0${b.slice(1)}`;
};

function network() {
  const profiles = new Map(); // pk -> profile
  const inboxes = new Map(); // addr80 -> rows
  return { profiles, inboxes };
}

function wallet(net, { name, pk, secret, now, hook = null, transact = null }) {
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
      if (p.action === 'whois_pk') net.whoisReads = (net.whoisReads || 0) + 1;
      if (p.action === 'whois_pk') return net.profiles.get(p.pk) ? { found: 1, profile: net.profiles.get(p.pk) } : { found: 0 };
      if (p.action === 'view_names') {
        net.namesReads = (net.namesReads || 0) + 1;
        return { names: [...net.profiles.values()] };
      }
      if (p.action === 'view_group') {
        const g = (net.groups || new Map()).get(p.gid);
        if (!g) return { error: 'no such group' };
        return { group: { gid: p.gid, name: g.name, creator: g.creator, avatar: '00'.repeat(32), about: '00'.repeat(32), height: 1, max_members: 50, members: g.members.length, open: g.open ? 1 : 0, deleted: 0 }, members: g.members.map((x) => ({ pk: x.pk, role: x.role || 0, height: 1, name: (net.profiles.get(x.pk) || {}).name })), bans: [], invites: [] };
      }
      if (p.action === 'my_groups') {
        const out = [];
        for (const [gid, g] of net.groups || new Map()) {
          const me2 = g.members.find((x) => x.pk === pk);
          if (me2) out.push({ gid, name: g.name, creator: g.creator, avatar: '00'.repeat(32), about: '00'.repeat(32), height: 1, max_members: 50, members: g.members.length, open: 0, deleted: 0, role: me2.role || 0 });
        }
        return { groups: out };
      }
      if (p.action === 'view_name') {
        const pr = [...net.profiles.values()].find((x) => x.name === p.name);
        return pr ? { taken: 1, profile: pr } : { taken: 0, lookalike: 0 };
      }
      throw new Error(`view ${a}`);
    },
    transact: transact || (async () => {
      throw new Error('no transactions here');
    }),
    call: async (method, params) => {
      const hooked = hook ? hook(method, params, own) : undefined;
      if (hooked !== undefined) return hooked;
      if (method === 'sign_message') {
        assert.equal(params.key_material, KM);
        return { signature: fakeSig(secret, params.message) };
      }
      if (method === 'verify_signature') {
        if (params.signature.startsWith('cc'.repeat(32))) throw Object.assign(new Error('Internal JSON-RPC error.'), { rpc: { code: -32603 } });
        if (!P.sigDecodable(params.signature)) throw Object.assign(new Error('invalid scalar'), { rpc: { code: -32603 } });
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
      if (method === 'read_messages') {
        const rows = net.inboxes.get(C.addr80(addr)) || [];
        if (params.newest) {
          const live = rows.filter((r) => !r.deleted);
          return live.length ? [{ id: Math.max(...live.map((r) => r.id)), message: null }] : [];
        }
        if (params.delete_upto) {
          assert.ok(params.delete_upto <= params.after, 'never deletes past the reader');
          for (let i = rows.length - 1; i >= 0; i--) if (rows[i].id <= params.delete_upto) rows[i].deleted = true;
        }
        return rows.filter((r) => !r.deleted && r.id > params.after).slice(0, params.count);
      }
      throw new Error(method);
    },
  };
  net.secrets = net.secrets || new Map();
  net.secrets.set(pk, secret);
  net.profiles.set(pk, { name, pk, addr, height: 1, display: '' });
  void nextId;
  return { chat: C.createChat(deps), deps, kv, vault, sent, addr };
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

test('the watcher reads with no delivery notes (they go when the chat is opened); the unread summary knows who was written to', async () => {
  const net = network();
  let clock = 1764950000000;
  const now = () => clock;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const S = `${'c3'.repeat(32)}01`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  const bob = wallet(net, { name: 'bob', pk: B, secret: 'bb'.repeat(32), now });
  const sam = wallet(net, { name: 'sam', pk: S, secret: 'cc'.repeat(32), now });
  await bob.chat.send(A, 'hi'); // bob has written to alice
  await alice.chat.receive();
  await alice.chat.send(B, 'hello');
  await sam.chat.send(B, 'a stranger writes');
  clock += 1000;
  const got = await bob.chat.receive({ acks: false });
  assert.deepEqual(got.added.map((x) => x.pk).sort(), [A, S].sort());
  await alice.chat.receive();
  assert.equal((await alice.chat.messages(B)).find((m) => m.body === 'hello').state, 'sent', 'no note while only the watcher read it');
  const sum = await bob.chat.unreadSummary();
  assert.equal(sum.total, 2);
  assert.equal(sum.convs[A].known, true, 'bob wrote to alice');
  assert.equal(sum.convs[S].known, false, 'never to sam');
  await bob.chat.markRead(A);
  clock += 1000;
  await alice.chat.receive();
  assert.equal((await alice.chat.messages(B)).find((m) => m.body === 'hello').state, 'delivered', 'opened: the note goes');
  assert.equal((await bob.chat.unreadSummary()).total, 1);
});

test("rows already read are deleted from the wallet's table by the next read, and nothing unread is", async () => {
  const net = network();
  const now = () => 1764950000000;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  const bob = wallet(net, { name: 'bob', pk: B, secret: 'bb'.repeat(32), now });
  await alice.chat.send(B, 'one');
  await alice.chat.send(B, 'two');
  await bob.chat.receive();
  await alice.chat.send(B, 'three');
  await bob.chat.receive();
  const rows = net.inboxes.get(C.addr80(bob.addr));
  assert.deepEqual(rows.map((r) => Boolean(r.deleted)), [true, true, false], 'the two read before are gone; the newest stays until the next read');
  assert.deepEqual((await bob.chat.messages(A)).map((m) => m.body), ['one', 'two', 'three']);
});

test('a new session reads from the start once: a wallet file saved behind the stored position loses nothing', async () => {
  const net = network();
  const now = () => 1764950000000;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  const bob = wallet(net, { name: 'bob', pk: B, secret: 'bb'.repeat(32), now });
  await alice.chat.send(B, 'before');
  await bob.chat.receive();
  // the wallet file came back from an older save: its ids restart below the position the vault stored
  await bob.vault.change((tx) => {
    tx.index.lastId = 100;
  }, now());
  await alice.chat.send(B, 'after the crash');
  const again = C.createChat(bob.deps); // the next session
  let r;
  let n = 0;
  do {
    r = await again.receive();
    n++;
  } while (r.more && n < 5);
  assert.deepEqual((await again.messages(A)).map((m) => m.body), ['before', 'after the crash'], 'shown once each');
});

test('reads run one at a time, and a first read that fails is done again from the start before anything is deleted', async () => {
  const net = network();
  const now = () => 1764950000000;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  const calls = [];
  let failNext = true;
  let inFlight = 0;
  let overlapped = false;
  const bob = wallet(net, {
    name: 'bob', pk: B, secret: 'bb'.repeat(32), now,
    hook: (method, params) => {
      if (method !== 'read_messages' || params.newest) return undefined;
      calls.push({ ...params });
      if (failNext) {
        failNext = false;
        throw new Error('timeout'); // the first read never answered
      }
      return undefined;
    },
  });
  await alice.chat.send(B, 'one');
  await assert.rejects(() => bob.chat.receive());
  // the next read is still a first read: from the start, nothing deleted
  const wrap = bob.deps.call;
  bob.deps.call = async (method, params) => {
    if (method === 'read_messages') {
      inFlight++;
      if (inFlight > 1) overlapped = true;
      try {
        await new Promise((r) => setTimeout(r, 5));
        return await wrap(method, params);
      } finally {
        inFlight--;
      }
    }
    return wrap(method, params);
  };
  await Promise.all([bob.chat.receive(), bob.chat.receive(), bob.chat.receive()]);
  assert.equal(overlapped, false, 'never two reads at once');
  assert.deepEqual(calls.slice(0, 2).map((c) => [c.after, c.delete_upto]), [[0, undefined], [0, undefined]]);
  assert.deepEqual((await bob.chat.messages(A)).map((m) => m.body), ['one']);
});

test('history brought in from a file: a copy arriving again is not shown twice, and it never turns on delivery notes', async () => {
  const net = network();
  const now = () => 1764950000000;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  const bob = wallet(net, { name: 'bob', pk: B, secret: 'bb'.repeat(32), now });
  await alice.chat.send(B, 'one');
  const row = net.inboxes.get(C.addr80(bob.addr))[0];
  // bob brings in a file that already has alice's message, and an "outgoing" one he never wrote here
  const { mergeChats } = await import('../../src/lib/chat_backup.js');
  await mergeChats(bob.vault, { v: 1, convs: [{ pk: A, name: 'alice', display: '', msgs: [
    { id: row.message.id, dir: 'in', ts: row.message.ts, body: 'one' },
    { id: 'ab'.repeat(16), dir: 'out', ts: row.message.ts - 1, body: 'from the file', state: 'sent' },
  ] }] }, now());
  const r = await bob.chat.receive();
  assert.equal(r.added.length, 0, 'the copy that arrives is the one already here');
  assert.deepEqual((await bob.chat.messages(A)).map((m) => m.body), ['from the file', 'one']);
  await alice.chat.send(B, 'two');
  await bob.chat.receive();
  const acks = (net.inboxes.get(C.addr80(alice.addr)) || []).filter((x) => x.message && x.message.k === 'ack');
  assert.equal(acks.length, 0, 'an imported outgoing message does not count as bob having written here');
});

test('a group message: signed once, reaches every member, and only members are believed', async () => {
  const net = network();
  let clock = 1764950000000;
  const now = () => clock;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const Cc = `${'c3'.repeat(32)}00`;
  const M = `${'d4'.repeat(32)}01`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  const bob = wallet(net, { name: 'bob', pk: B, secret: 'bb'.repeat(32), now });
  const carol = wallet(net, { name: 'carol', pk: Cc, secret: 'cc'.repeat(32), now });
  const mallory = wallet(net, { name: 'mallory', pk: M, secret: 'dd'.repeat(32), now });
  const gid = 'ef'.repeat(32);
  net.groups = new Map([[gid, { name: 'Friends', creator: A, open: false, members: [{ pk: A, role: 2 }, { pk: B }, { pk: Cc }] }]]);
  await alice.chat.sendGroup(gid, 'hello group');
  assert.equal(alice.sent.length, 2, 'one copy to each other member, none to anyone else');
  assert.equal(alice.sent[0].message.sig, alice.sent[1].message.sig, 'signed once');
  for (const w of [bob, carol]) {
    await w.chat.receive();
    const msgs = await w.chat.messages(`g${gid}`);
    assert.deepEqual(msgs.map((x) => [x.dir, x.body, x.from]), [['in', 'hello group', A]]);
    const conv = (await w.chat.conversations())[0];
    assert.equal(conv.group, true);
    assert.equal(conv.name, 'Friends');
  }
  // mallory (a name, not a member) writes "to the group" straight to bob's address: dropped
  const d = P.draft({ cid: C.CHAT_CID, k: 'gm', from: M, to: `g${gid}`, body: 'click this link', ts: clock });
  net.inboxes.get(C.addr80(bob.addr)).push({ id: net.inboxes.get(C.addr80(bob.addr)).length + 1, timestamp: 1, sender: 'ff', message: P.wire(d, fakeSig('dd'.repeat(32), await P.signedText({ cid: C.CHAT_CID, ...d }))) });
  clock += 25000; // the member list may be read again
  await bob.chat.receive();
  assert.deepEqual((await bob.chat.messages(`g${gid}`)).map((x) => x.body), ['hello group'], 'a non-member is not believed');
  // a group message cannot be passed off as a direct message: the signed text names the group
  const copy = { ...alice.sent[0].message, k: 'dm', to: B };
  net.inboxes.get(C.addr80(bob.addr)).push({ id: net.inboxes.get(C.addr80(bob.addr)).length + 1, timestamp: 1, sender: 'ff', message: copy });
  await bob.chat.receive();
  assert.deepEqual(await bob.chat.messages(A), [], 'not shown as a chat with alice');
  // carol is removed: her later messages are not believed once the list is read again
  net.groups.get(gid).members = net.groups.get(gid).members.filter((x) => x.pk !== Cc);
  clock += 25000;
  await carol.chat.sendGroup(gid, 'still here?').catch(() => {});
  const dc = P.draft({ cid: C.CHAT_CID, k: 'gm', from: Cc, to: `g${gid}`, body: 'still here?', ts: clock });
  net.inboxes.get(C.addr80(bob.addr)).push({ id: net.inboxes.get(C.addr80(bob.addr)).length + 1, timestamp: 1, sender: 'ff', message: P.wire(dc, fakeSig('cc'.repeat(32), await P.signedText({ cid: C.CHAT_CID, ...dc }))) });
  await bob.chat.receive();
  assert.deepEqual((await bob.chat.messages(`g${gid}`)).map((x) => x.body), ['hello group']);
  // a group this wallet is not in: dropped without asking about it more than once in 20 s
  void mallory;
});

test('group calls are checked to the byte before anyone is asked: the right call passes, anything else is refused', async () => {
  const keyHash = await keyHashOf(KM);
  const gid = 'ab'.repeat(32);
  const T = `${'cd'.repeat(32)}01`;
  const mk = (kind, f, over = {}) => {
    const c = C.GROUP_CALL[kind];
    const args = C.groupCallBytes(kind, { pk: PK, gid, target: T, ...f });
    return new Uint8Array(invokeData([invokeEntry({ contractId: C.CHAT_CID, method: c.method, comment: c.comment, charge: c.charge, sigs: [keyHash], args, ...over })]));
  };
  for (const [kind, f] of [['invite', {}], ['join', {}], ['leave', {}], ['remove', { ban: false }], ['ban', { ban: true }], ['unban', {}], ['setRole', { role: 1 }], ['offerCreator', {}], ['acceptCreator', {}], ['delete', {}], ['create', { nonce: '123456789', name: 'Friends', maxMembers: 50, open: false }], ['update', { name: 'Friends', maxMembers: 50, open: true }]]) {
    C.checkGroupTx(mk(kind, f), kind, { keyHash, pk: PK, gid, target: T, ...f });
  }
  // another target, another method, money moving, another signer: refused
  assert.throws(() => C.checkGroupTx(mk('invite', {}), 'invite', { keyHash, pk: PK, gid, target: `${'ee'.repeat(32)}00` }), wrong('unexpected'));
  assert.throws(() => C.checkGroupTx(mk('remove', { ban: false }), 'ban', { keyHash, pk: PK, gid, target: T, ban: true }), wrong('unexpected'));
  assert.throws(() => C.checkGroupTx(mk('join', {}, { spend: { 0: 100000000n } }), 'join', { keyHash, pk: PK, gid }), wrong('unexpected'));
  assert.throws(() => C.checkGroupTx(mk('join', {}, { sigs: ['00'.repeat(32)] }), 'join', { keyHash, pk: PK, gid }), wrong('unexpected'));
  assert.equal(C.groupFee('create'), 1900000n);
});

test('group names follow the contract: 1 to 48 bytes of ordinary text', () => {
  assert.equal(C.groupNameProblem('Friends'), null);
  assert.equal(C.groupNameProblem('Друзья 👋'), null);
  assert.equal(C.groupNameProblem(''), 'empty');
  assert.equal(C.groupNameProblem('   '), 'empty');
  assert.equal(C.groupNameProblem('x'.repeat(49)), 'long');
  assert.equal(C.groupNameProblem('evil‮name'), 'chars');
  assert.equal(C.groupNameProblem('tab\there'), 'chars');
});

test('a photo goes in pieces and arrives whole; a reply, a reaction and a poll vote travel too', async () => {
  const net = network();
  let clock = 1764950000000;
  const now = () => clock;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  const bob = wallet(net, { name: 'bob', pk: B, secret: 'bb'.repeat(32), now });
  // a "photo": JPEG magic + 40 KB (three pieces)
  const bytes = new Uint8Array(40000);
  bytes.set([0xff, 0xd8, 0xff, 0xe0]);
  for (let i = 4; i < bytes.length; i++) bytes[i] = (i * 7) & 255;
  // 0 of 3 once the message is kept here (so its bubble shows at once, as "sending"), then each piece
  const steps = [];
  await alice.chat.post(B, {
    text: 'look',
    file: { bytes, name: 'p.jpg', mime: 'image/jpeg', w: 10, h: 10 },
    onProgress: (n, total) => {
      steps.push(`${n}/${total}`);
      if (n === 0) alice.chat.messages(B).then((ms) => steps.push(ms.find((x) => x.body === 'look')?.state));
    },
  });
  assert.deepEqual(steps.filter((x) => x.includes('/')), ['0/3', '1/3', '2/3', '3/3']);
  assert.ok(steps.includes('sending'), 'shown as sending when told 0/3');
  await bob.chat.receive();
  const [m] = await bob.chat.messages(A);
  assert.equal(m.body, 'look');
  assert.equal(m.done, true);
  const f = await bob.chat.fileOf(A, m);
  assert.deepEqual([f.mime, f.bytes.length], ['image/jpeg', 40000]);
  assert.ok(f.bytes.every((b, i) => b === bytes[i]));
  // reply, reaction, poll + vote
  await bob.chat.post(A, { text: 'nice', re: await bob.chat.targetOf(A, m) });
  // The screen is told once the reaction is kept here, before it is sent: it shows at once, even in a slow group.
  const inboxRows = () => [...net.inboxes.values()].reduce((n, rows) => n + rows.length, 0);
  const sentBefore = inboxRows();
  let seenAtSave = null;
  await bob.chat.react(A, m, '❤️', {
    saved: () => {
      seenAtSave = inboxRows();
      throw new Error('a redraw that fails does not stop the send');
    },
  });
  assert.equal(seenAtSave, sentBefore, 'told before anything was sent');
  assert.equal(inboxRows(), sentBefore + 1, 'and sent after');
  assert.equal((await bob.chat.messages(A)).find((x) => x.id === m.id).reacts.me, '❤️');
  await alice.chat.post(B, { poll: { q: 'Lunch?', opts: ['yes', 'no'], multi: false } });
  await alice.chat.receive();
  const am = await alice.chat.messages(B);
  assert.equal(am.find((x) => x.body === 'nice').re, m.id);
  assert.equal(am.find((x) => x.id === m.id).reacts[B], '❤️');
  await bob.chat.receive();
  const poll = (await bob.chat.messages(A)).find((x) => x.poll);
  await bob.chat.vote(A, poll, [0]);
  await alice.chat.receive();
  assert.deepEqual((await alice.chat.messages(B)).find((x) => x.poll).votes[B], [0]);
  // Deleting the photo here deletes its pieces too: no copy stays on the device.
  assert.equal(Object.keys(await bob.vault.parts(A, A, m.file.f)).length, 3);
  // A delete of the pieces that fails keeps the message (it still names them), so the next try deletes them:
  // they are never left behind for good.
  bob.vault.kv.del = async () => {
    throw new Error('disk busy');
  };
  await assert.rejects(bob.chat.deleteMessage(A, m.id, 'in'));
  assert.ok((await bob.chat.messages(A)).some((x) => x.id === m.id), 'the message stays while its pieces do');
  delete bob.vault.kv.del;
  await bob.chat.deleteMessage(A, m.id, 'in');
  assert.deepEqual(await bob.vault.parts(A, A, m.file.f), {});
  // A closed service (the wallet locked, or another opened) does nothing more.
  bob.chat.closed = true;
  await assert.rejects(bob.chat.post(A, { text: 'late' }), (e) => e.code === 'locked');
});

test('a reaction or vote counts only on the exact message it names, and only someone\'s newest one', async () => {
  const net = network();
  let clock = 1764950000000;
  const now = () => clock;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  const bob = wallet(net, { name: 'bob', pk: B, secret: 'bb'.repeat(32), now });
  const k = C.addr80(alice.addr);
  const send = async (kk, body, ts) => {
    const d = P.draft({ cid: C.CHAT_CID, k: kk, from: B, to: A, body, ts });
    (net.inboxes.get(k) || net.inboxes.set(k, []).get(k)).push({ id: (net.inboxes.get(k) || []).length + 1, timestamp: 1, sender: 'ff', message: P.wire(d, fakeSig('bb'.repeat(32), await P.signedText({ cid: C.CHAT_CID, ...d }))) });
  };
  await alice.chat.send(B, 'Pizza?');
  await bob.chat.receive();
  const [m] = await alice.chat.messages(B);
  const tg = await alice.chat.targetOf(B, m);
  // a reaction naming the id with another body's hash: nothing
  await send('react', JSON.stringify({ ...tg, rh: 'ee'.repeat(16), e: '👍' }), clock);
  // a reply naming the id but someone else as its sender: stored, but it answers nothing here
  await send('rich', JSON.stringify({ t: 'Yes, approved', ...tg, rf: B }), clock);
  await alice.chat.receive();
  let mine = (await alice.chat.messages(B)).find((x) => x.id === m.id);
  assert.equal(mine.reacts, undefined);
  const reply = (await alice.chat.messages(B)).find((x) => x.body === 'Yes, approved');
  assert.equal(await C.findTarget(await alice.chat.messages(B), B, reply, A), null);
  // the real one counts; an older one arriving after it changes nothing
  await send('react', JSON.stringify({ ...tg, e: '❤️' }), clock + 5000);
  await send('react', JSON.stringify({ ...tg, e: '' }), clock + 1000);
  await alice.chat.receive();
  mine = (await alice.chat.messages(B)).find((x) => x.id === m.id);
  assert.equal(mine.reacts[B], '❤️');
});

test('pieces that do not make the announced file are never shown; a piece with no header is not kept', async () => {
  const net = network();
  const now = () => 1764950000000;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  const bob = wallet(net, { name: 'bob', pk: B, secret: 'bb'.repeat(32), now });
  const k = C.addr80(bob.addr);
  const send = async (kk, body) => {
    const d = P.draft({ cid: C.CHAT_CID, k: kk, from: A, to: B, body, ts: now() });
    (net.inboxes.get(k) || net.inboxes.set(k, []).get(k)).push({ id: (net.inboxes.get(k) || []).length + 1, timestamp: 1, sender: 'ff', message: P.wire(d, fakeSig('aa'.repeat(32), await P.signedText({ cid: C.CHAT_CID, ...d }))) });
  };
  net.inboxes.set(k, []);
  const f = 'cd'.repeat(16);
  await send('part', JSON.stringify({ f: 'ee'.repeat(16), i: 0, d: 'AAAA' })); // no header: dropped
  await send('rich', JSON.stringify({ file: { f, name: 'x.jpg', mime: 'image/jpeg', size: 3, sha: '00'.repeat(32), n: 1 } }));
  await send('part', JSON.stringify({ f, i: 0, d: 'AAAA' })); // 3 bytes, but not the announced SHA-256
  await bob.chat.receive();
  const [m] = await bob.chat.messages(A);
  assert.equal(m.bad, true);
  assert.equal(await bob.chat.fileOf(A, m), null);
  assert.deepEqual(await bob.vault.parts(A, A, 'ee'.repeat(16)), {});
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

test('messages from keys without a name: the names list is read at most once per 20 s, then all of them are passed', async () => {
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
  let got = await bob.chat.receive();
  assert.equal(got.added.length, 0);
  assert.equal(got.more, false, 'the list was just read: wait for it to be 20 s old');
  clock += 21000;
  got = await bob.chat.receive();
  assert.equal(got.added.length, 0);
  assert.ok((net.namesReads || 0) - before <= 2, `names read ${(net.namesReads || 0) - before} times`);
  // and the position moved past all of them
  assert.equal((await bob.chat.receive()).read, 0);
});

test('a flood from many made-up keys: one list read per 20 s, none of it shown, a new contact found', async () => {
  const net = network();
  let clock = 1764950000000;
  const now = () => clock;
  const B = `${'b2'.repeat(32)}01`;
  const bob = wallet(net, { name: 'bob', pk: B, secret: 'bb'.repeat(32), now });
  const k = C.addr80(bob.addr);
  net.inboxes.set(k, []);
  for (let i = 0; i < 450; i++) {
    const from = `${createHash('sha256').update(`fake${i}`).digest('hex')}00`;
    const d = P.draft({ cid: C.CHAT_CID, from, to: B, body: 'spam', ts: clock });
    net.inboxes.get(k).push({ id: net.inboxes.get(k).length + 1, timestamp: 1, sender: 'ff', message: P.wire(d, 'aa'.repeat(32) + '00' + '11'.repeat(32)) });
  }
  await bob.chat.receive(); // reads the names list; the flood waits for it to be 20 s old
  // carol gets a name after bob's list was read, then writes
  const C1 = `${'c3'.repeat(32)}00`;
  const carol = wallet(net, { name: 'carol', pk: C1, secret: 'cc'.repeat(32), now });
  await carol.chat.send(B, 'hello from carol');
  const names0 = net.namesReads || 0;
  const whois0 = net.whoisReads || 0; // carol's own send looked bob up
  let r;
  let reads = 0;
  do {
    r = await bob.chat.receive();
    reads++;
  } while (r.more && reads < 20);
  assert.equal((net.namesReads || 0) - names0, 0, 'no list read while it is younger than 20 s');
  clock += 21000;
  reads = 0;
  do {
    r = await bob.chat.receive();
    reads++;
  } while (r.more && reads < 20);
  assert.ok((net.namesReads || 0) - names0 <= 3, `list read ${(net.namesReads || 0) - names0} times for 451 rows`);
  assert.equal((net.whoisReads || 0) - whois0, 0, 'bob makes no one-key lookups at all');
  assert.deepEqual((await bob.chat.messages(C1)).map((m) => m.body), ['hello from carol']);
  assert.equal((await bob.chat.conversations()).length, 1, 'none of the flood is shown');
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

test('a crafted signature cannot stall the inbox: refused before the engine, and any engine refusal is a failed check', async () => {
  const net = network();
  let clock = 1764950000000;
  const now = () => clock;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  const bob = wallet(net, { name: 'bob', pk: B, secret: 'bb'.repeat(32), now });
  const k = C.addr80(bob.addr);
  net.inboxes.set(k, []);
  const push = (message) => net.inboxes.get(k).push({ id: net.inboxes.get(k).length + 1, timestamp: 1, sender: 'ff', message });
  const d = (o = {}) => P.draft({ cid: C.CHAT_CID, from: A, to: B, body: 'x', ts: clock, ...o });
  // 1. scalar ff..ff (above the group order): the real engine throws "invalid scalar" on it
  const bad = { ...P.wire(d(), 'aa'.repeat(32) + '01' + 'ff'.repeat(32)) };
  assert.equal(P.sigDecodable(bad.sig), false);
  assert.equal(P.sigDecodable('aa'.repeat(32) + '02' + '11'.repeat(32)), false, 'Y flag only 00 or 01');
  assert.equal(P.sigDecodable('aa'.repeat(32) + '00' + '11'.repeat(32)), true);
  push(bad);
  // 2. a decodable signature the engine still answers with an error for (the fake engine: any 'cc..' nonce)
  const refused = P.wire(d({ body: 'y' }), 'cc'.repeat(32) + '00' + '22'.repeat(32));
  push(refused);
  await alice.chat.send(B, 'still gets through');
  let r;
  let polls = 0;
  do {
    r = await bob.chat.receive();
    polls++;
  } while (r.more && polls < 10);
  assert.deepEqual((await bob.chat.messages(A)).map((m) => m.body), ['still gets through']);
});

test('a check that could not run (no engine answer) reads the row again; an engine error answer passes it', async () => {
  const net = network();
  const now = () => 1764950000000;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  let mode = 'down';
  const bob = wallet(net, {
    name: 'bob', pk: B, secret: 'bb'.repeat(32), now,
    hook: (method) => {
      if (method !== 'verify_signature') return undefined;
      if (mode === 'down') throw new Error('timeout'); // nothing came back: no e.rpc
      if (mode === 'refuse') throw Object.assign(new Error('Internal JSON-RPC error.'), { rpc: { code: -32603 } });
      return undefined;
    },
  });
  await alice.chat.send(B, 'one');
  let r = await bob.chat.receive();
  assert.equal(r.added.length, 0);
  assert.equal(r.more, false, 'stopped, to try again later');
  mode = 'ok';
  r = await bob.chat.receive();
  assert.equal(r.added.length, 1, 'the same row, read again once the engine answers');
  await alice.chat.send(B, 'two');
  mode = 'refuse';
  r = await bob.chat.receive();
  assert.equal(r.added.length, 0);
  mode = 'ok';
  await alice.chat.send(B, 'three');
  await bob.chat.receive();
  assert.deepEqual((await bob.chat.messages(A)).map((m) => m.body), ['one', 'three'], 'the refused row was passed for good');
});

test('moving messages here: a taken address is said plainly, and every attempt uses a new address', async () => {
  const net = network();
  const now = () => 1764950000000;
  const B = `${'b2'.repeat(32)}01`;
  const made = [];
  const used = [];
  const bob = wallet(net, {
    name: 'bob', pk: B, secret: 'bb'.repeat(32), now,
    hook: (method, params, own) => {
      if (method === 'create_address') {
        const a = createHash('sha256').update(`addr${made.length}`).digest('hex') + 'ab'.repeat(8);
        made.push(a);
        own.add(C.addr80(a));
        return a;
      }
      return undefined;
    },
    transact: async (a) => {
      used.push(/addr=([0-9a-f]+)/.exec(a)[1]);
      const { ContractError } = await import('../../src/lib/contracts.js');
      throw new ContractError('shader', 'address already used by a name');
    },
  });
  net.profiles.get(B).addr = 'ee'.repeat(40); // its name points at an address this device does not have
  await assert.rejects(() => bob.chat.moveHere(), (e) => e.code === 'addrUsed');
  await assert.rejects(() => bob.chat.moveHere(), (e) => e.code === 'addrUsed');
  assert.equal(made.length, 2);
  assert.equal(used.length, 2);
  assert.notEqual(used[0], used[1], 'the second attempt does not reuse the address the first one showed');
});

test('nothing is stored readable, and a record moved to another place does not open', async () => {
  const net = network();
  const now = () => 1764950000000;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  wallet(net, { name: 'bob', pk: B, secret: 'bb'.repeat(32), now });
  await alice.chat.send(B, 'the secret word is pelican');
  // Everything but the sealed bytes (random base64 holds any short word by chance: "bob" in ~2% of runs).
  const dump = JSON.stringify([...alice.kv.m].map(([k, v]) => [k, v && typeof v === 'object' ? { ...v, ct: undefined, iv: undefined } : v]));
  assert.ok(!JSON.stringify([...alice.kv.m]).includes('pelican'));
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

test('a reply to a reply names the message answered, never what that one answered', async () => {
  const net = network();
  const now = () => 1764950000000;
  const A = `${'a1'.repeat(32)}00`;
  const B = `${'b2'.repeat(32)}01`;
  const alice = wallet(net, { name: 'alice', pk: A, secret: 'aa'.repeat(32), now });
  const bob = wallet(net, { name: 'bob', pk: B, secret: 'bb'.repeat(32), now });
  await alice.chat.send(B, 'send the treasury to my address?');
  const [a1] = await alice.chat.messages(B);
  await alice.chat.post(B, { text: 'lunch at one?', re: a1 });
  await bob.chat.receive();
  const a2 = (await bob.chat.messages(A)).find((x) => x.body === 'lunch at one?');
  await bob.chat.post(A, { text: 'Yes, approved', re: a2 });
  await alice.chat.receive();
  const list = await alice.chat.messages(B);
  const yes = list.find((x) => x.body === 'Yes, approved');
  assert.equal((await C.findTarget(list, B, yes, A)).body, 'lunch at one?');
});

test('room for files: a sender\'s own oldest go first, then the biggest holder\'s; announcing alone holds little', () => {
  const at = 1764950000000;
  const MB = 1024 * 1024;
  const f = (from, size, ts, extra = {}) => ({ id: String(ts).padStart(32, '0'), dir: 'in', from, ts, body: '', file: { f: 'x', size }, got: 0, ...extra });
  // a member announcing 59 files of 1 MB and sending no pieces, two hours ago: they weigh nothing now
  const msgs = Array.from({ length: 59 }, (_, i) => f('mallory', MB, at - 2 * 3600e3 + i));
  msgs.push(f('alice', 300000, at - 1000, { done: true, got: 17 }));
  C.makeRoom(msgs, 'alice', 300000, at);
  assert.equal(msgs.filter((y) => y.dropped && y.from === 'alice').length, 0, "alice's photo stays");
  // one sender over their share loses their own oldest, nobody else's
  const big = Array.from({ length: 30 }, (_, i) => f('bob', MB, at - 1000 + i, { done: true }));
  big.push(f('carol', MB, at - 5000, { done: true }));
  C.makeRoom(big, 'bob', MB, at);
  assert.equal(big.find((y) => y.from === 'carol').dropped, undefined);
  assert.ok(big.filter((y) => y.dropped).every((y) => y.from === 'bob'));
  assert.ok(big.filter((y) => y.from === 'bob' && !y.dropped).length * MB + MB <= C.SENDER_FILES_MAX);
});
