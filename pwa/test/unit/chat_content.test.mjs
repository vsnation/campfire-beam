// What a message can carry (lib/chat_content.js): every shape checked; files recognised by their bytes.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as X from '../../src/lib/chat_content.js';

const id = (n) => n.toString(16).padStart(32, '0');
const file = (o = {}) => ({ f: id(1), name: 'a.jpg', mime: 'image/jpeg', size: 20000, sha: 'ab'.repeat(32), n: 2, ...o });

test('rich bodies: text, a reply, one attachment at most; anything else refused', () => {
  assert.deepEqual(X.parseRich(JSON.stringify({ t: 'hi', re: id(9) })), { t: 'hi', re: id(9) });
  assert.ok(X.parseRich(JSON.stringify({ file: file() })));
  assert.equal(X.parseRich(JSON.stringify({ file: file({ n: 3 }) })), null, 'piece count must follow the size');
  assert.equal(X.parseRich(JSON.stringify({ file: file({ size: X.FILE_MAX_BYTES + 1 }) })), null);
  assert.equal(X.parseRich(JSON.stringify({ file: file(), poll: { q: 'x', opts: ['a', 'b'] } })), null, 'one attachment');
  assert.equal(X.parseRich(JSON.stringify({ t: 'x', evil: 1 })), null);
  assert.equal(X.parseRich(JSON.stringify({})), null);
  assert.equal(X.parseRich('not json'), null);
  assert.equal(X.parseRich(JSON.stringify({ tip: { amount: '0' } })), null);
  assert.ok(X.parseRich(JSON.stringify({ tip: { amount: '100000000' } })));
  assert.equal(X.cleanFile(file({ name: '../../etc/passwd' })).name, '.._.._etc_passwd');
  assert.equal(X.cleanFile(file({ z: 'brotli' })), null);
  assert.equal(X.cleanFile(file({ z: 'gzip' })).z, 'gzip');
});

test('polls, votes, reactions, pieces', () => {
  assert.equal(X.cleanPoll({ q: 'Lunch?', opts: ['yes'] }), null, 'two options at least');
  assert.equal(X.cleanPoll({ q: 'Lunch?', opts: Array(11).fill('x') }), null);
  assert.deepEqual(X.cleanPoll({ q: 'Lunch?', opts: ['yes', 'no'], multi: true }), { q: 'Lunch?', opts: ['yes', 'no'], multi: true });
  assert.deepEqual(X.parseVote(JSON.stringify({ re: id(1), o: [2, 0] })), { re: id(1), o: [0, 2] });
  assert.equal(X.parseVote(JSON.stringify({ re: id(1), o: [1, 1] })), null);
  assert.deepEqual(X.parseReact(JSON.stringify({ re: id(1), e: '👍' })), { re: id(1), e: '👍' });
  assert.deepEqual(X.parseReact(JSON.stringify({ re: id(1), e: '' })), { re: id(1), e: '' });
  assert.equal(X.parseReact(JSON.stringify({ re: id(1), e: 'lol' })), null, 'an emoji, not words');
  assert.equal(X.parsePart(JSON.stringify({ f: id(1), i: 0, d: 'AAAA' })).i, 0);
  assert.equal(X.parsePart(JSON.stringify({ f: id(1), i: 0, d: '<script>' })), null);
  assert.equal(X.parsePart(JSON.stringify({ f: id(1), i: X.FILE_MAX_PARTS, d: 'AAAA' })), null);
});

test('files are recognised by their bytes, never by the sender\'s word', () => {
  assert.equal(X.sniff(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0])), 'image/jpeg');
  assert.equal(X.sniff(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), 'image/png');
  assert.equal(X.sniff(new TextEncoder().encode('<svg onload="alert(1)">')), null, 'an SVG is never shown');
  assert.equal(X.sniff(new TextEncoder().encode('<html><script>')), null);
  assert.equal(X.sniff(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0])), 'audio/webm');
});
