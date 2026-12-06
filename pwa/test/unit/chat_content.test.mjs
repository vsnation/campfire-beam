// What a message can carry (lib/chat_content.js): every shape checked; files recognised by their bytes.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as X from '../../src/lib/chat_content.js';

const id = (n) => n.toString(16).padStart(32, '0');
const file = (o = {}) => ({ f: id(1), name: 'a.jpg', mime: 'image/jpeg', size: 20000, sha: 'ab'.repeat(32), n: 2, ...o });

test('rich bodies: text, a reply, one attachment at most; anything else refused', () => {
  const tg = { re: id(9), rh: 'ab'.repeat(16), rf: 'cd'.repeat(32) + '01' };
  assert.deepEqual(X.parseRich(JSON.stringify({ t: 'hi', ...tg })), { t: 'hi', ...tg });
  assert.equal(X.parseRich(JSON.stringify({ t: 'hi', re: id(9) })), null, 'a reply names the sender and the body too');
  assert.equal(X.parseRich(JSON.stringify({ t: 'hi', ...tg, rh: 'zz' })), null);
  assert.ok(X.parseRich(JSON.stringify({ file: file() })));
  assert.equal(X.parseRich(JSON.stringify({ file: file({ n: 3 }) })), null, 'piece count must follow the size');
  assert.equal(X.parseRich(JSON.stringify({ file: file({ size: X.FILE_MAX_BYTES + 1 }) })), null);
  assert.equal(X.parseRich(JSON.stringify({ file: file(), poll: { q: 'x', opts: ['a', 'b'] } })), null, 'one attachment');
  assert.equal(X.parseRich(JSON.stringify({ t: 'x', evil: 1 })), null);
  assert.equal(X.parseRich(JSON.stringify({})), null);
  assert.equal(X.parseRich('not json'), null);
  const to = 'ef'.repeat(32) + '00';
  assert.equal(X.parseRich(JSON.stringify({ tip: { amount: '0', to } })), null);
  assert.ok(X.parseRich(JSON.stringify({ tip: { amount: '100000000', to } })));
  assert.equal(X.parseRich(JSON.stringify({ tip: { amount: '100000000' } })), null, 'a tip names who it is for');
  assert.equal(X.cleanFile(file({ name: 'invoice\u202efdp.exe' })).name, 'invoicefdp.exe', 'direction marks removed');
  assert.equal(X.cleanFile(file({ name: '../../etc/passwd' })).name, '.._.._etc_passwd');
  assert.equal(X.cleanFile(file({ z: 'brotli' })), null);
  assert.equal(X.cleanFile(file({ z: 'gzip' })).z, 'gzip');
});

test('polls, votes, reactions, pieces', () => {
  assert.equal(X.cleanPoll({ q: 'Lunch?', opts: ['yes'] }), null, 'two options at least');
  assert.equal(X.cleanPoll({ q: 'Lunch?', opts: Array(11).fill('x') }), null);
  assert.deepEqual(X.cleanPoll({ q: 'Lunch?', opts: ['yes', 'no'], multi: true }), { q: 'Lunch?', opts: ['yes', 'no'], multi: true });
  const tg = { re: id(1), rh: 'ab'.repeat(16), rf: 'cd'.repeat(32) + '01' };
  assert.deepEqual(X.parseVote(JSON.stringify({ ...tg, o: [2, 0] })), { ...tg, o: [0, 2] });
  assert.equal(X.parseVote(JSON.stringify({ ...tg, o: [1, 1] })), null);
  assert.equal(X.parseVote(JSON.stringify({ re: id(1), o: [0] })), null, 'a vote names the poll\'s sender and body');
  assert.deepEqual(X.parseReact(JSON.stringify({ ...tg, e: '👍' })), { ...tg, e: '👍' });
  assert.deepEqual(X.parseReact(JSON.stringify({ ...tg, e: '' })), { ...tg, e: '' });
  assert.equal(X.parseReact(JSON.stringify({ ...tg, e: 'lol' })), null, 'an emoji, not words');
  assert.equal(X.parseReact(JSON.stringify({ ...tg, e: '👍\u202e' })), null, 'no direction marks');
  assert.equal(X.parseReact(JSON.stringify({ re: id(1), e: '👍' })), null);
  assert.equal(X.parsePart(JSON.stringify({ f: id(1), i: 0, d: 'AAAA' })).i, 0);
  assert.equal(X.parsePart(JSON.stringify({ f: id(1), i: 0, d: '<script>' })), null);
  assert.equal(X.parsePart(JSON.stringify({ f: id(1), i: X.FILE_MAX_PARTS, d: 'AAAA' })), null);
});

test('an image\'s size is read from its bytes', () => {
  const png = new Uint8Array(33);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  png.set([0, 0, 0x4e, 0x20, 0, 0, 0x4e, 0x20], 16); // 20000 x 20000
  assert.deepEqual(X.imageSize(png), { w: 20000, h: 20000 });
  assert.ok(20000 * 20000 > X.IMAGE_MAX_PIXELS);
  const jpg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0x01, 0x2c, 0x00, 0xc8, 3, 0, 0, 0]);
  assert.deepEqual(X.imageSize(jpg), { w: 200, h: 300 });
  const gif = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x10, 0, 0x20, 0, 0, 0]);
  assert.deepEqual(X.imageSize(gif), { w: 16, h: 32 });
  // a 1x1 screen with a huge first frame: the frame counts
  const gif2 = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0, 0x2c, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0, 0]);
  assert.deepEqual(X.imageSize(gif2), { w: 65535, h: 65535 });
  // JPEG fill bytes before the frame marker are skipped, not read as a length
  const jpg2 = Uint8Array.from([0xff, 0xd8, 0xff, 0xff, 0xff, 0xc0, 0, 11, 8, 0xff, 0xff, 0xff, 0xff, 3, 0, 0, 0]);
  assert.deepEqual(X.imageSize(jpg2), { w: 65535, h: 65535 });
  // A JPEG whose comment spells a small WebP header is measured as the JPEG it is (its frame: 65535 x 65535)
  const sneaky = new Uint8Array(50);
  sneaky.set([0xff, 0xd8, 0xff, 0xfe, 0, 32]); // a comment covering bytes 4..35
  sneaky.set([0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20], 8); // "WEBPVP8 "
  sneaky.set([16, 0, 16, 0], 26);
  sneaky.set([0xff, 0xc0, 0, 11, 8, 0xff, 0xff, 0xff, 0xff, 3, 0, 0, 0], 36);
  assert.equal(X.sniff(sneaky), 'image/jpeg');
  assert.deepEqual(X.imageSize(sneaky), { w: 65535, h: 65535 });
  // the reaction check refuses every time, not every other time
  for (let i = 0; i < 4; i++) assert.equal(X.cleanEmoji('👍\u202e'), null);
});

test('files are recognised by their bytes, never by the sender\'s word', () => {
  assert.equal(X.sniff(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0])), 'image/jpeg');
  assert.equal(X.sniff(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), 'image/png');
  assert.equal(X.sniff(new TextEncoder().encode('<svg onload="alert(1)">')), null, 'an SVG is never shown');
  assert.equal(X.sniff(new TextEncoder().encode('<html><script>')), null);
  assert.equal(X.sniff(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0])), 'audio/webm');
});
