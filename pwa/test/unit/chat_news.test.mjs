// New-message cards and the unread count (lib/chat_news.js): when a card may show, what it says, the badge.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mayAnnounce, convOfRoute, badgeText, cardFor, news, setNewsHandlers, noteArrived, refreshUnread, CALM_SCREENS, watcherReads, RECHECK_UNNAMED_MS, RECHECK_UNNAMED_CHATS_MS } from '../../src/lib/chat_news.js';

const BOB = 'a'.repeat(66);
const ANN = 'b'.repeat(66);

test('a card only on a calm screen, in sight, with no sheet open, and never for the chat already open', () => {
  assert.equal(mayAnnounce({ screen: 'home', key: BOB }), true);
  assert.equal(mayAnnounce({ screen: 'activity', key: BOB }), true);
  for (const screen of ['dapps', 'send', 'review', 'txStatus', 'swap', 'changePassword', 'backup', 'ownerKey', 'deleteWallet', 'unlock', 'fastStart', 'messages']) {
    assert.equal(mayAnnounce({ screen, key: BOB }), false, screen);
  }
  assert.equal(mayAnnounce({ screen: 'home', key: BOB, overlay: true }), false, 'not over a sheet (an approval)');
  assert.equal(mayAnnounce({ screen: 'home', key: BOB, hidden: true }), false, 'not while out of sight');
  assert.equal(mayAnnounce({ screen: 'chatThread', params: { pk: BOB }, key: BOB }), false, 'that chat is open');
  assert.equal(mayAnnounce({ screen: 'chatThread', params: { pk: ANN }, key: BOB }), true, 'another chat is open');
  assert.equal(mayAnnounce({ screen: 'groupThread', params: { gid: 7 }, key: 'g7' }), false);
  assert.equal(mayAnnounce({ screen: 'groupThread', params: { gid: 7 }, key: 'g8' }), true);
  assert.equal(mayAnnounce({ screen: 'home', key: null }), false);
  for (const s of ['send', 'review', 'txStatus']) assert.ok(!CALM_SCREENS.has(s));
});

test('the conversation a screen shows', () => {
  assert.equal(convOfRoute('chatThread', { pk: BOB }), BOB);
  assert.equal(convOfRoute('groupThread', { gid: '12' }), 'g12');
  assert.equal(convOfRoute('home', {}), null);
  assert.equal(convOfRoute('chatThread', null), null);
});

test('the badge: nothing at none, the number up to 9, then 9+', () => {
  assert.equal(badgeText(0), '');
  assert.equal(badgeText(-3), '');
  assert.equal(badgeText('x'), '');
  assert.equal(badgeText(1), '1');
  assert.equal(badgeText(9), '9');
  assert.equal(badgeText(10), '9+');
  assert.equal(badgeText(250), '9+');
});

test('what the card says: one chat by name, several by count (newest first)', () => {
  const convs = {
    [BOB]: { unread: 3, name: 'bob', lastText: 'hi there', group: false, known: true },
    [ANN]: { unread: 1, name: 'ann', lastText: 'Buy my coin at scam.example', group: false, known: false },
    g7: { unread: 2, name: 'Friends', lastText: '@bob: lunch?', group: true, known: true },
  };
  assert.deepEqual(cardFor([BOB], convs), { key: BOB, group: false, name: 'bob', text: 'hi there', count: 3, more: 0 });
  assert.deepEqual(cardFor(['g7', 'g7'], convs), { key: 'g7', group: true, name: 'Friends', text: '@bob: lunch?', count: 2, more: 0 });
  assert.deepEqual(cardFor([ANN], convs), { key: ANN, group: false, name: 'ann', text: null, count: 1, more: 0 }, "a stranger's words are not shown");
  assert.deepEqual(cardFor([BOB, ANN, 'g7'], convs), { key: null, names: [{ name: 'Friends', group: true }, { name: 'ann', group: false }, { name: 'bob', group: false }], more: 3 });
  assert.equal(cardFor(['c'.repeat(66)], convs), null, 'a chat not counted (blocked, or read meanwhile): no card');
  assert.equal(cardFor([], convs), null);
});

test('the count tells its listeners only when it changes; arrivals and reads reach the watcher', () => {
  const seen = [];
  const off = news.onChange((n) => seen.push(n));
  news.set(2, {});
  news.set(2, {});
  news.set(0);
  news.set(-1);
  off();
  news.set(5);
  assert.deepEqual(seen, [2, 0]);
  news.set(0);

  const got = [];
  noteArrived([{ pk: BOB, id: '1' }]); // no watcher yet: nothing happens
  setNewsHandlers({ arrived: (a) => got.push(['arrived', a.length]), refresh: () => got.push(['refresh']) });
  noteArrived([{ pk: BOB, id: '1' }, { pk: ANN, id: '2' }]);
  noteArrived([]);
  refreshUnread();
  setNewsHandlers();
  refreshUnread();
  assert.deepEqual(got, [['arrived', 2], ['refresh']]);
});

test('Home reads messages only for a wallet that has, or may have, an @name', () => {
  const now = 1_800_000_000_000;
  const made = { id: 'w1' };
  // made here, never in Messages: no name possible, nothing read (Home of a new wallet costs the engine nothing)
  assert.equal(watcherReads({ hint: null, record: made, hasChats: false, now }), false);
  // Messages opened here (every wallet that took a name here did): read, and the answer becomes the hint
  assert.equal(watcherReads({ hint: null, record: made, hasChats: true, now }), true);
  // restored or imported: its words may hold a name taken elsewhere
  assert.equal(watcherReads({ hint: null, record: { id: 'w2', restored: true }, hasChats: false, now }), true);
  assert.equal(watcherReads({ hint: null, record: { id: 'w3', imported: true }, hasChats: false, now }), true);
  // named: always read
  assert.equal(watcherReads({ hint: { named: true, at: now - 10 * RECHECK_UNNAMED_MS }, record: made, hasChats: false, now }), true);
  // seen without a name: not again until a day later; with chats here, an hour later (a registration may have
  // been waiting to confirm)
  assert.equal(watcherReads({ hint: { named: false, at: now - 1000 }, record: made, hasChats: false, now }), false);
  assert.equal(watcherReads({ hint: { named: false, at: now - RECHECK_UNNAMED_MS - 1 }, record: made, hasChats: false, now }), true);
  assert.equal(watcherReads({ hint: { named: false, at: now - 1000 }, record: made, hasChats: true, now }), false);
  assert.equal(watcherReads({ hint: { named: false, at: now - RECHECK_UNNAMED_CHATS_MS - 1 }, record: made, hasChats: true, now }), true);
  // dated in the future (the clock was wrong when it was written): looked at again
  assert.equal(watcherReads({ hint: { named: false, at: now + 3600000 }, record: made, hasChats: false, now }), true);
});
