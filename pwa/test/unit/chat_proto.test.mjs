// Messages (lib/chat_proto.js): what is signed, and what a received message must pass before it is
// looked up or verified. SBBS does not say who sent a message, so every field is checked here.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as P from '../../src/lib/chat_proto.js';

const CID = 'ab'.repeat(32);
const ME = `${'11'.repeat(32)}00`;
const BOB = `${'22'.repeat(32)}01`;
// The engine's layout: X (32 bytes), Y flag 00/01, scalar below the group order.
const SIG = `${'cd'.repeat(32)}01${'5e'.repeat(32)}`;
const NOW = 1764950000000;

function msg(over = {}) {
  return { ...P.wire(P.draft({ cid: CID, from: BOB, to: ME, body: 'hi', ts: NOW, id: 'ef'.repeat(16) }), SIG), ...over };
}

test('the signed text binds contract, kind, keys, id, time and the body', async () => {
  const base = { cid: CID, k: 'dm', from: BOB, to: ME, id: 'ef'.repeat(16), ts: NOW, body: 'hi' };
  const s = await P.signedText(base);
  assert.equal(s, `pwa-chat/1|${CID}|dm|${BOB}|${ME}|${'ef'.repeat(16)}|${NOW}|${await P.sha256Hex('hi')}`);
  for (const [k, v] of [['cid', 'ac'.repeat(32)], ['k', 'ack'], ['from', ME], ['to', BOB], ['id', '00'.repeat(16)], ['ts', NOW + 1], ['body', 'hi!']]) {
    assert.notEqual(await P.signedText({ ...base, [k]: v }), s, k);
  }
  // a body holding the separator cannot shift fields: it is hashed
  assert.ok(!(await P.signedText({ ...base, body: `x|${CID}` })).includes(`x|${CID}`));
});

test('drafts are checked', () => {
  assert.throws(() => P.draft({ cid: CID, from: BOB, to: BOB, body: 'x' }), /self/);
  assert.throws(() => P.draft({ cid: CID, from: 'zz', to: ME, body: 'x' }), /key/);
  assert.throws(() => P.draft({ cid: 'x', from: BOB, to: ME, body: 'x' }), /cid/);
  assert.throws(() => P.draft({ cid: CID, from: BOB, to: ME, body: 'x'.repeat(P.BODY_MAX_CHARS + 1) }), /tooLong/);
  assert.throws(() => P.draft({ cid: CID, from: BOB, to: ME, body: '\u{1F600}'.repeat(4001) }), /tooLong/);
  assert.throws(() => P.draft({ cid: CID, k: 'ack', from: BOB, to: ME, body: 'not an id' }), /ack body/);
  assert.throws(() => P.draft({ cid: CID, k: 'pay', from: BOB, to: ME, body: 'x' }), /kind/);
  assert.equal(P.draft({ cid: CID, from: BOB, to: ME, body: '' }).body, '');
  assert.throws(() => P.wire(P.draft({ cid: CID, from: BOB, to: ME, body: 'x' }), 'short'), /sig/);
});

test('a received message: only well-formed, to me, in time, not seen', () => {
  const ok = P.precheck(msg(), { myKey: ME, now: NOW });
  assert.equal(ok.ok, true);
  const why = (m, opts = {}) => P.precheck(m, { myKey: ME, now: NOW, ...opts }).why;
  assert.equal(why(null), 'notOurs');
  assert.equal(why('text'), 'notOurs');
  assert.equal(why([]), 'notOurs');
  assert.equal(why({ ...msg(), pwachat: 2 }), 'notOurs');
  assert.equal(why({ ...msg(), extra: 1 }), 'shape');
  const { sig, ...noSig } = msg();
  assert.equal(why(noSig), 'shape');
  assert.equal(why(msg({ sig: sig.slice(2) })), 'shape');
  // the engine throws on these instead of answering false: refused here
  assert.equal(why(msg({ sig: `${'cd'.repeat(32)}02${'5e'.repeat(32)}` })), 'shape', 'Y flag above 1');
  assert.equal(why(msg({ sig: `${'cd'.repeat(32)}01${'ff'.repeat(32)}` })), 'shape', 'scalar above the group order');
  assert.equal(why(msg({ sig: `${'cd'.repeat(32)}01fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141` })), 'shape', 'scalar equal to the order');
  assert.equal(why(msg({ sig: `${'cd'.repeat(32)}01fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364140` })), undefined, 'one below the order is fine');
  assert.equal(why(msg({ from: 'x' })), 'shape');
  assert.equal(why(msg({ id: 'EF'.repeat(16) })), 'shape');
  assert.equal(why(msg({ k: 'pay' })), 'kind');
  assert.equal(why(msg({ to: BOB })), 'notForMe');
  assert.equal(why(msg({ from: ME })), 'fromMe');
  assert.equal(why(msg({ ts: NOW + P.MAX_SKEW_MS + 1 })), 'time');
  assert.equal(why(msg({ ts: NOW - P.MAX_AGE_MS - 1 })), 'time');
  assert.equal(why(msg({ ts: '1' })), 'time');
  assert.equal(why(msg({ ts: 1.5 })), 'time');
  assert.equal(why(msg({ body: 5 })), 'body');
  assert.equal(why(msg({ body: 'x'.repeat(P.BODY_MAX_CHARS + 1) })), 'body');
  assert.equal(why(msg({ k: 'ack', body: 'x' })), 'body');
  assert.equal(why(msg(), { seen: (f, id) => f === BOB && id === 'ef'.repeat(16) }), 'seen');
});

test('random sender fields and ids', () => {
  const a = P.randomSender();
  assert.match(a, /^0{16}[0-9a-f]{64}$/);
  assert.notEqual(P.randomSender(), a);
  assert.match(P.newMsgId(), /^[0-9a-f]{32}$/);
});

test('shown text loses direction overrides and hidden characters, keeps lines', () => {
  assert.equal(P.displayText('pay ‮evil‬ now'), 'pay evil now');
  assert.equal(P.displayText('a​b﻿c\u0007d'), 'abcd');
  assert.equal(P.displayText('line 1\nline 2\tx'), 'line 1\nline 2\tx');
  assert.equal(P.displayText('Привет 👋 مرحبا'), 'Привет 👋 مرحبا');
});
