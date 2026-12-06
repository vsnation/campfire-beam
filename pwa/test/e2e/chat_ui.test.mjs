// The chat screens, no money and no network peers: messages are put in this wallet's own vault, then drawn.
//   node --test test/e2e/chat_ui.test.mjs
// Formatting (bold, italic, code, links that ask before opening), a reply's quote, reactions, a poll, a file
// that did not arrive whole; swipe left to reply; the right-click menu; the header pinned while scrolling.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer, launch, recordedPage, waitScreen, shot, sleep, PWA } from './harness.mjs';
import { createWallet, waitHome } from './flows.mjs';

const PORT = 8823;
const tid = (id) => `[data-testid="${id}"]`;
const PEER = `${'c3'.repeat(32)}01`;
let tmp, srv, browser;

test.before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'campfire-chatui-'));
  execFileSync(process.execPath, [join(PWA, 'tools', 'build.mjs'), '--out', join(tmp, 'dist'), '--quiet'], { cwd: PWA });
  srv = await startServer({ root: join(tmp, 'dist'), port: PORT });
  browser = await launch();
});
test.after(async () => {
  if (browser) await browser.close();
  if (srv) srv.stop();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

test('a conversation: formatting, quotes, reactions, a poll; swipe to reply; the menu; the header stays', { timeout: 15 * 60000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'en-GB', hasTouch: true, isMobile: true });
  const { page } = await recordedPage(ctx, { label: 'chatui' });
  await page.goto(srv.url);
  await createWallet(page, { password: `chatui-${Math.random().toString(36).slice(2, 10)}` });
  await waitHome(page, { timeout: 10 * 60000 });
  await page.evaluate(() => window.__campfire.go('messages'));
  await waitScreen(page, 'messages');
  // the get-a-name form is shown once Messages has read the contract and opened this wallet's vault
  await page.waitForSelector(tid('chat-name'), { timeout: 10 * 60000 });
  await page.waitForFunction(async () => Boolean((await import('./lib/chat_vault.js')).openedChatVault()), null, { timeout: 60000, polling: 500 });
  // seed: 30 messages (so the page scrolls), with formatting, a reply, reactions and a poll
  await page.evaluate(async (peer) => {
    const { openedChatVault } = await import('./lib/chat_vault.js');
    const v = openedChatVault();
    const id = (n) => n.toString(16).padStart(32, '0');
    const t0 = Date.now() - 3600000;
    await v.change(async (tx) => {
      const c = await tx.conv(peer);
      for (let i = 0; i < 26; i++) c.msgs.push({ id: id(i + 1), dir: i % 2 ? 'out' : 'in', ts: t0 + i * 60000, body: `Message number ${i + 1}`, ...(i % 2 ? { state: 'delivered' } : {}) });
      c.msgs.push({ id: id(100), dir: 'in', ts: t0 + 30 * 60000, body: 'This is **bold**, _italic_, ~~gone~~ and `code`. See https://beam.mw/downloads.' });
      c.msgs.push({ id: id(101), dir: 'out', ts: t0 + 31 * 60000, body: 'Answering that', state: 'sent', re: id(100), reacts: { [peer]: '❤️' } });
      c.msgs.push({ id: id(102), dir: 'in', ts: t0 + 32 * 60000, body: '', poll: { q: 'Lunch at noon?', opts: ['Yes', 'No'], multi: false }, votes: { [peer]: [0] } });
      c.msgs.push({ id: id(103), dir: 'in', ts: t0 + 33 * 60000, body: '', file: { f: id(9), name: 'p.jpg', mime: 'image/jpeg', size: 30000, sha: 'ab'.repeat(32), n: 2 }, got: 1 });
      tx.index.convs[peer] = { name: 'carol', display: '', lastTs: t0 + 33 * 60000, lastText: 'Photo', lastDir: 'in', unread: 0 };
    });
  }, PEER);
  await page.evaluate((pk) => window.__campfire.go('chatThread', { pk, name: 'carol' }), PEER);
  await waitScreen(page, 'chatThread');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="chat-msg"]').length === 30, null, { timeout: 30000 });
  const fmt = page.locator(`[data-msg-id="${'0'.repeat(29)}064"]`); // message 100
  assert.equal(await fmt.locator('strong').textContent(), 'bold');
  assert.equal(await fmt.locator('em').textContent(), 'italic');
  assert.equal(await fmt.locator('s').textContent(), 'gone');
  assert.equal(await fmt.locator('code').textContent(), 'code');
  assert.equal(await fmt.locator(tid('chat-link')).textContent(), 'https://beam.mw/downloads');
  assert.equal(await page.locator(tid('chat-quote')).count(), 1);
  assert.doesNotMatch(await page.textContent(tid('chat-quote')), /\*\*|~~|`/, 'a quote shows text, not formatting marks');
  assert.match(await page.textContent(tid('chat-reacts')), /❤️/);
  assert.match(await page.textContent(tid('chat-poll')), /Lunch at noon\?.*Votes: 1/s);
  assert.match(await page.textContent(tid('chat-file-wait')), /1 of 2/);
  await shot(page, 'chatui-01-thread');
  // a link asks before it opens, and names where it goes
  await fmt.locator(tid('chat-link')).click();
  await page.waitForSelector(tid('chat-link-open'));
  assert.match(await page.textContent('.sheet'), /beam\.mw/);
  await shot(page, 'chatui-02-link');
  await page.keyboard.press('Escape');
  // the header stays at the top after scrolling up
  await page.evaluate(() => window.scrollTo(0, 0));
  await sleep(300);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight / 2));
  await sleep(300);
  const top = await page.evaluate(() => document.querySelector('.chat-screen .topbar').getBoundingClientRect().top);
  assert.ok(Math.abs(top) < 2, `the header moved to ${top}`);
  await shot(page, 'chatui-03-scrolled');
  // swipe a message left: the reply bar
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await sleep(300);
  const box = await fmt.boundingBox();
  const y = box.y + box.height / 2;
  await page.evaluate(({ x, y }) => {
    const el = document.querySelector(`[data-msg-id="${'0'.repeat(29)}064"]`);
    const touch = (type, cx) => el.dispatchEvent(new TouchEvent(type, { bubbles: true, touches: type === 'touchend' ? [] : [new Touch({ identifier: 1, target: el, clientX: cx, clientY: y })], changedTouches: [new Touch({ identifier: 1, target: el, clientX: cx, clientY: y })] }));
    touch('touchstart', x);
    for (let d = 10; d <= 80; d += 10) touch('touchmove', x - d);
    touch('touchend', x - 80);
  }, { x: box.x + box.width / 2, y });
  await page.waitForSelector(tid('chat-reply-bar'), { timeout: 5000 });
  assert.match(await page.textContent(tid('chat-reply-bar')), /bold/);
  await shot(page, 'chatui-04-swipe-reply');
  // the menu: reactions and actions
  await page.locator('[data-testid="chat-msg"]', { hasText: 'Message number 3' }).click({ button: 'right' });
  await page.waitForSelector(tid('chat-react-pick'));
  assert.equal(await page.locator(tid('chat-react-pick')).count(), 6);
  const fits = await page.evaluate(() => [...document.querySelectorAll('[data-testid="chat-react-pick"]')].every((b) => b.getBoundingClientRect().right <= window.innerWidth));
  assert.ok(fits, 'every reaction fits on the screen');
  assert.equal(await page.locator(tid('chat-delete-msg')).count(), 1);
  // the favourite: 👍 to start with; a long press (here a right click) on ❤️ makes it the double-tap reaction
  assert.equal(await page.getAttribute(`${tid('chat-react-pick')}.fav`, 'aria-label'), '👍');
  await page.locator(tid('chat-react-pick')).nth(1).click({ button: 'right' });
  await page.waitForFunction(() => document.querySelector('[data-testid="chat-react-pick"].fav')?.getAttribute('aria-label') === '❤️', null, { timeout: 10000 });
  assert.match(await page.textContent('.react-hint'), /❤️/);
  assert.ok(await page.locator(tid('chat-react-pick')).first().isVisible(), 'choosing a favourite does not react or close the menu');
  await shot(page, 'chatui-05-menu');
  await page.click(tid('chat-delete-msg'));
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="chat-msg"]').length === 29, null, { timeout: 10000 });
});
