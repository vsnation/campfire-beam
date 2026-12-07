// New messages while the wallet is open elsewhere: the red count on Home's Chats tile and the card at the top.
// No network peers: the running wallet's chat service is given a stand-in for what arrives (receive) and what
// waits unread (unreadSummary); everything else (the watcher, the card, the count, opening the chat, the rules
// about where a card may show, a lock) is the app's own.
//   node --test test/e2e/chat_news.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer, launch, recordedPage, waitScreen, shot, sleep, PWA } from './harness.mjs';
import { createWallet, waitHome, lock } from './flows.mjs';

const PORT = 8827;
const tid = (id) => `[data-testid="${id}"]`;
const BOB = `${'b0'.repeat(32)}02`;
const ANN = `${'a0'.repeat(32)}03`;
let tmp, srv, browser;

test.before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'campfire-chatnews-'));
  execFileSync(process.execPath, [join(PWA, 'tools', 'build.mjs'), '--out', join(tmp, 'dist'), '--quiet'], { cwd: PWA });
  srv = await startServer({ root: join(tmp, 'dist'), port: PORT });
  browser = await launch();
});
test.after(async () => {
  if (browser) await browser.close();
  if (srv) srv.stop();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

/** The stand-in: messages queued here arrive at the next read; `unread` is what waits. */
async function standIn(page) {
  await page.evaluate(async () => {
    const { chatOf } = await import('./screens/messages.js');
    const { app } = await import('./app.js');
    // the watcher reads only for a wallet that has an @name (lib/chat_news.js watcherReads): this one has
    await (await import('./lib/chat_hint.js')).setChatHint(app.record, true);
    const svc = chatOf({});
    window.__news = { queue: [], unread: { total: 0, convs: {} } };
    svc.receive = async () => {
      const added = window.__news.queue.splice(0);
      return { added, read: added.length, more: false };
    };
    svc.unreadSummary = async () => JSON.parse(JSON.stringify(window.__news.unread));
    svc.markRead = async () => {};
  });
}

/** Someone writes: queued for the next read, and counted. */
const arrive = (page, list, unread) => page.evaluate(({ list, unread }) => {
  window.__news.queue.push(...list);
  window.__news.unread = unread;
}, { list, unread });

const badge = (page) => page.evaluate(() => {
  const b = document.querySelector('[data-testid="chats-unread"]');
  return b && !b.hidden ? b.textContent : '';
});

test('a message elsewhere: a card says who, the Chats tile counts it; quiet where it must be', { timeout: 20 * 60000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'en-GB', hasTouch: true, isMobile: true });
  const { page, rec } = await recordedPage(ctx, { label: 'chatnews' });
  const password = `news-${Math.random().toString(36).slice(2, 10)}`;
  await page.goto(srv.url);
  await createWallet(page, { password });
  await waitHome(page, { timeout: 10 * 60000 });
  await standIn(page);
  assert.equal(await badge(page), '', 'nothing waits: no count');

  // 1. On Home, @bob writes: the card comes down within a read (10 s), the tile shows 1.
  await arrive(page, [{ pk: BOB, id: '1' }], { total: 1, convs: { [BOB]: { unread: 1, name: 'bob', lastText: 'Lunch at 1?', lastTs: Date.now(), group: false, known: true } } });
  await page.waitForSelector(tid('chat-news'), { timeout: 20000 });
  assert.equal(await page.textContent(`${tid('chat-news')} .news-title`), '@bob');
  assert.equal(await page.textContent(`${tid('chat-news')} .news-text`), 'Lunch at 1?');
  assert.equal(await badge(page), '1');
  assert.equal(await page.getAttribute(tid('messages'), 'aria-label'), 'Messages, 1 unread');
  await sleep(400);
  await shot(page, 'news-01-card-light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await shot(page, 'news-02-card-dark');
  await page.emulateMedia({ colorScheme: 'light' });

  // 2. Left alone it goes by itself; the count stays.
  await page.waitForSelector(tid('chat-news'), { state: 'detached', timeout: 9000 });
  assert.equal(await badge(page), '1');
  await shot(page, 'news-03-badge-only');

  // 3. More from @bob and from @ann at once: one card for both chats, the count adds up; past nine it says 9+.
  await arrive(page, [{ pk: BOB, id: '2' }, { pk: ANN, id: '3' }], {
    total: 12,
    convs: { [BOB]: { unread: 2, name: 'bob', lastText: 'Are you there?', group: false, known: true }, [ANN]: { unread: 10, name: 'ann', lastText: 'Sent you the file', group: false, known: true } },
  });
  await page.waitForSelector(tid('chat-news'), { timeout: 20000 });
  assert.equal(await page.textContent(`${tid('chat-news')} .news-title`), 'New messages in 2 chats');
  assert.equal(await page.textContent(`${tid('chat-news')} .news-text`), '@ann, @bob');
  assert.equal(await badge(page), '9+');
  assert.equal(await page.$$eval(tid('chat-news'), (l) => l.length), 1, 'never two cards');
  await shot(page, 'news-04-two-chats');
  // the cross sends it away
  await page.click(tid('chat-news-close'));
  await page.waitForSelector(tid('chat-news'), { state: 'detached', timeout: 3000 });

  // 4. A tap on the card opens that chat, and the card goes.
  await arrive(page, [{ pk: BOB, id: '4' }], { total: 13, convs: { [BOB]: { unread: 3, name: 'bob', lastText: 'Call me', group: false, known: true }, [ANN]: { unread: 10, name: 'ann', lastText: 'Sent you the file', group: false, known: true } } });
  await page.waitForSelector(tid('chat-news'), { timeout: 20000 });
  assert.equal(await page.textContent(`${tid('chat-news')} .news-text`), '3 new · Call me');
  await page.evaluate(() => (window.__news.unread = { total: 10, convs: { [Object.keys(window.__news.unread.convs)[1]]: window.__news.unread.convs[Object.keys(window.__news.unread.convs)[1]] } }));
  await page.click(tid('chat-news-open'));
  await waitScreen(page, 'chatThread');
  await page.waitForSelector(tid('chat-news'), { state: 'detached', timeout: 1500 }); // gone once the chat is open

  // 5. In @bob's chat, @bob writes again: no card (it is on screen). @ann writes: a card.
  await arrive(page, [{ pk: BOB, id: '5' }], { total: 10, convs: { [ANN]: { unread: 10, name: 'ann', lastText: 'Sent you the file', group: false, known: true } } });
  await sleep(7000);
  assert.equal(await page.$(tid('chat-news')), null, 'not for the chat already open');
  await arrive(page, [{ pk: ANN, id: '6' }], { total: 11, convs: { [ANN]: { unread: 11, name: 'ann', lastText: 'Hello?', group: false, known: true } } });
  await page.waitForSelector(tid('chat-news'), { timeout: 12000 });
  assert.equal(await page.textContent(`${tid('chat-news')} .news-title`), '@ann');
  await shot(page, 'news-05-card-over-other-chat');

  // 6. On Send (money being filled in): never a card, only the count.
  await page.evaluate(() => window.__campfire.go('send'));
  await waitScreen(page, 'send');
  await page.waitForSelector(tid('chat-news'), { state: 'detached', timeout: 1500 }); // the card goes when a payment screen opens
  await arrive(page, [{ pk: BOB, id: '7' }], { total: 12, convs: { [BOB]: { unread: 1, name: 'bob', lastText: 'pay me', group: false, known: true }, [ANN]: { unread: 11, name: 'ann', lastText: 'Hello?', group: false, known: true } } });
  await sleep(13000);
  assert.equal(await page.$(tid('chat-news')), null, 'never over a payment');
  assert.equal(await page.evaluate(() => window.__news.queue.length), 0, 'it was read all the same');

  // 7. Over an open sheet: no card.
  await page.evaluate(() => window.__campfire.go('home'));
  await waitHome(page);
  await page.click(tid('tokens-entry'));
  await page.waitForSelector('.overlay');
  await arrive(page, [{ pk: BOB, id: '8' }], { total: 13, convs: { [BOB]: { unread: 2, name: 'bob', lastText: 'hm', group: false, known: true }, [ANN]: { unread: 11, name: 'ann', lastText: 'Hello?', group: false, known: true } } });
  await sleep(13000);
  assert.equal(await page.$(tid('chat-news')), null, 'not over a sheet');

  // 8. A lock: no card, no count left behind.
  await page.keyboard.press('Escape');
  await page.evaluate(() => document.querySelectorAll('.overlay').forEach((o) => o.remove()));
  await arrive(page, [{ pk: ANN, id: '9' }], { total: 14, convs: { [ANN]: { unread: 12, name: 'ann', lastText: 'last one', group: false, known: true } } });
  await page.waitForSelector(tid('chat-news'), { timeout: 20000 });
  await lock(page);
  await page.waitForSelector(tid('chat-news'), { state: 'detached', timeout: 1500 }); // a lock takes the card away
  assert.equal(await page.evaluate(async () => (await import('./lib/chat_news.js')).news.total), 0, 'and the count');

  assert.deepEqual(rec.errors, [], 'no page errors');
  await ctx.close();
});
