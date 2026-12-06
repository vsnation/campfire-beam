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
    const { bodyHash } = await import('./lib/chat.js');
    const v = openedChatVault();
    const firstBody = 'This is **bold**, _italic_, ~~gone~~ and `code`. See https://beam.mw/downloads.';
    const rh = await bodyHash(firstBody);
    const id = (n) => n.toString(16).padStart(32, '0');
    const t0 = Date.now() - 3600000;
    await v.change(async (tx) => {
      const c = await tx.conv(peer);
      for (let i = 0; i < 26; i++) c.msgs.push({ id: id(i + 1), dir: i % 2 ? 'out' : 'in', ts: t0 + i * 60000, body: `Message number ${i + 1}`, ...(i % 2 ? { state: 'delivered' } : {}) });
      c.msgs.push({ id: id(100), dir: 'in', ts: t0 + 30 * 60000, body: firstBody });
      c.msgs.push({ id: id(104), dir: 'in', ts: t0 + 30 * 60000 + 1, body: '> What the docs say\n> on two lines\nAnd **bold _with italic_** plus a ||secret||\n```js\nconst x = 1;\nconsole.log(x);\n```' });
      c.msgs.push({ id: id(101), dir: 'out', ts: t0 + 31 * 60000, body: 'Answering that', state: 'sent', re: id(100), rh, rf: peer, reacts: { [peer]: '❤️' } });
      c.msgs.push({ id: id(102), dir: 'in', ts: t0 + 32 * 60000, body: '', poll: { q: 'Lunch at noon?', opts: ['Yes', 'No'], multi: false }, votes: { [peer]: [0] } });
      c.msgs.push({ id: id(103), dir: 'in', ts: t0 + 33 * 60000, body: '', file: { f: id(9), name: 'p.jpg', mime: 'image/jpeg', size: 30000, sha: 'ab'.repeat(32), n: 2 }, got: 1 });
      tx.index.convs[peer] = { name: 'carol', display: '', lastTs: t0 + 33 * 60000, lastText: 'Photo', lastDir: 'in', unread: 0 };
    });
  }, PEER);
  await page.evaluate((pk) => window.__campfire.go('chatThread', { pk, name: 'carol' }), PEER);
  await waitScreen(page, 'chatThread');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="chat-msg"]').length === 31, null, { timeout: 30000 });
  const fmt = page.locator(`[data-msg-id$=":${'0'.repeat(29)}064"]`); // message 100
  assert.equal(await fmt.locator('strong').textContent(), 'bold');
  assert.equal(await fmt.locator('em').textContent(), 'italic');
  assert.equal(await fmt.locator('s').textContent(), 'gone');
  assert.equal(await fmt.locator('code').textContent(), 'code');
  assert.equal(await fmt.locator(tid('chat-link')).textContent(), 'https://beam.mw/downloads');
  assert.equal(await page.locator(tid('chat-quote')).count(), 1);
  assert.doesNotMatch(await page.textContent(tid('chat-quote')), /\*\*|~~|`/, 'a quote shows text, not formatting marks');
  assert.match(await page.textContent(tid('chat-reacts')), /❤️/);
  // Under the production CSP (no style="" attributes): the poll bar's share is set through the style object.
  assert.equal((await page.$eval(tid('chat-poll-opt'), (el) => getComputedStyle(el).getPropertyValue('--share'))).trim(), '100%');
  // A link has no href: a middle or modified click cannot open it past the confirm sheet.
  assert.equal(await page.$eval(tid('chat-link'), (el) => el.getAttribute('href')), null);
  // A real reply carries the reply arrow, which a "> quote" written in a message does not.
  assert.equal(await page.$$eval(`${tid('chat-quote')} svg`, (els) => els.length > 0), true);
  assert.match(await page.textContent(tid('chat-poll')), /Lunch at noon\?.*Votes: 1/s);
  assert.match(await page.textContent(tid('chat-file-wait')), /1 of 2/);
  // Telegram's blocks: a quote block, nesting, a spoiler (hidden until tapped), a code block with its language
  const rich = page.locator(`[data-msg-id$=":${'0'.repeat(29)}068"]`); // message 104
  assert.match(await rich.locator(tid('chat-blockquote')).textContent(), /What the docs say\non two lines/);
  assert.equal(await rich.locator('strong em').textContent(), 'with italic');
  assert.equal(await rich.locator(tid('chat-code-block')).locator('.code-head span').textContent(), 'js');
  assert.match(await rich.locator(tid('chat-code-block')).locator('pre').textContent(), /const x = 1;\nconsole\.log\(x\);/);
  const sp = rich.locator(tid('chat-spoiler'));
  assert.equal(await sp.evaluate((e) => getComputedStyle(e).color), 'rgba(0, 0, 0, 0)', 'a spoiler is hidden');
  await sp.scrollIntoViewIfNeeded();
  await page.evaluate(() => document.querySelector('[data-testid="chat-spoiler"]').click());
  assert.ok(await sp.evaluate((e) => e.classList.contains('shown')), 'tapping shows it');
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
    const el = document.querySelector(`[data-msg-id$=":${'0'.repeat(29)}064"]`);
    const touch = (type, cx) => el.dispatchEvent(new TouchEvent(type, { bubbles: true, touches: type === 'touchend' ? [] : [new Touch({ identifier: 1, target: el, clientX: cx, clientY: y })], changedTouches: [new Touch({ identifier: 1, target: el, clientX: cx, clientY: y })] }));
    touch('touchstart', x);
    for (let d = 10; d <= 80; d += 10) touch('touchmove', x - d);
    touch('touchend', x - 80);
  }, { x: box.x + box.width / 2, y });
  await page.waitForSelector(tid('chat-reply-bar'), { timeout: 5000 });
  assert.match(await page.textContent(tid('chat-reply-bar')), /bold/);
  await shot(page, 'chatui-04-swipe-reply');
  // the formatting bar while text is selected in the box (the box is enabled for this check)
  await page.evaluate(() => {
    const b = document.querySelector('[data-testid="chat-compose"]');
    b.disabled = false;
    b.focus();
    b.value = 'make this bold';
    b.setSelectionRange(5, 9);
    b.dispatchEvent(new Event('select'));
  });
  await page.waitForSelector(`${tid('chat-format-bar')}:not(.hidden)`, { timeout: 5000 });
  const barFit = await page.evaluate(() => {
    const bar = document.querySelector('[data-testid="chat-format-bar"]');
    const bs = [...bar.querySelectorAll('button')].map((b) => { const r = b.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right), getComputedStyle(b).minWidth, getComputedStyle(b).flex]; });
    const r = bar.getBoundingClientRect();
    return { vw: window.innerWidth, bar: [Math.round(r.left), Math.round(r.right), getComputedStyle(bar).display, getComputedStyle(bar.parentElement).width], bs };
  });
  const wide = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const out = [];
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect();
      if (r.width && r.right > 390.5) out.push(`${el.tagName.toLowerCase()}.${[...el.classList].join('.')}[${Math.round(r.left)},${Math.round(r.right)}]`);
    }
    return { vw, scrollW: document.documentElement.scrollWidth, out: out.slice(0, 12) };
  });
  assert.equal(wide.scrollW, wide.vw, `the chat is wider than the phone: ${JSON.stringify(wide)}`);
  assert.ok(barFit.bs.every((b) => b[1] <= barFit.bar[1]), `the formatting bar's buttons overflow it: ${JSON.stringify(barFit)}`);
  await shot(page, 'chatui-04b-format-bar');
  await page.click(`${tid('chat-format-bar')} [data-format="bold"]`);
  assert.equal(await page.inputValue(tid('chat-compose')), 'make **this** bold');
  await page.evaluate(() => {
    const b = document.querySelector('[data-testid="chat-compose"]');
    b.value = '';
    b.blur();
  });
  // Double tap: counted from the touches themselves (iPhone Safari sends no dblclick for them), once per double tap,
  // never for two slow taps or on a link; a mouse double click too. This wallet has no @name yet, so each counted
  // double tap says so in a note: the notes are counted.
  await page.evaluate(() => {
    window.__buzz = 0;
    new MutationObserver((rs) => {
      for (const r of rs) for (const n of r.addedNodes) if (n.classList && n.classList.contains('toast') && /@name/.test(n.textContent)) window.__buzz++;
    }).observe(document.body, { childList: true });
  });
  const buzzes = () => page.evaluate(() => window.__buzz);
  const tapTwice = async (loc, gap) => {
    await loc.scrollIntoViewIfNeeded();
    const b = await loc.boundingBox();
    const [x, y] = [b.x + Math.min(20, b.width / 2), b.y + b.height / 2];
    await page.touchscreen.tap(x, y);
    await sleep(gap);
    await page.touchscreen.tap(x, y);
    await sleep(400);
  };
  const seven = page.locator('[data-testid="chat-msg"]', { hasText: 'Message number 7' }).locator('.text');
  await page.evaluate(() => {
    window.__noDbl = (e) => e.stopPropagation();
    document.addEventListener('dblclick', window.__noDbl, true); // as on an iPhone
  });
  await tapTwice(seven, 120);
  assert.equal(await buzzes(), 1, 'a double tap reacts without any dblclick');
  await page.evaluate(() => document.removeEventListener('dblclick', window.__noDbl, true));
  await tapTwice(seven, 120);
  assert.equal(await buzzes(), 2, 'once, when the browser sends a dblclick as well');
  await tapTwice(seven, 600);
  assert.equal(await buzzes(), 2, 'two slow taps are not a double tap');
  await tapTwice(fmt.locator(tid('chat-link')), 120);
  assert.equal(await buzzes(), 2, 'a double tap on a link is not a reaction');
  await page.keyboard.press('Escape'); // the link's "open?" sheet, if one opened
  await sleep(300);
  await seven.dblclick();
  await sleep(400);
  assert.equal(await buzzes(), 3, 'a mouse double click reacts');
  await sleep(1500);
  // The + sits level with the field (it hung 8 px low).
  const mid = async (sel) => page.locator(sel).boundingBox().then((b) => b.y + b.height / 2);
  assert.ok(Math.abs((await mid(tid('chat-attach'))) - (await mid(tid('chat-compose')))) <= 1, 'the + is level with the field');
  // "/" lists what can follow (here, a chat with one person: /tip amount); a tap writes it, and the list goes.
  await page.evaluate(() => document.querySelectorAll('.toast').forEach((x) => x.remove()));
  await page.fill(tid('chat-compose'), '/');
  await page.waitForSelector(`${tid('chat-cmd-hints')}:not(.hidden)`, { timeout: 5000 });
  const hintBox = await page.locator(tid('chat-cmd-hint')).first().boundingBox();
  assert.ok(hintBox.x >= 0 && hintBox.x + hintBox.width <= 390, 'the command fits on the screen');
  assert.ok((await page.locator(`${tid('chat-cmd-hint')} svg`).first().boundingBox()).width <= 24, 'its icon is icon-sized');
  // the whole form first (/tip @username amount [asset id]), then the short one this chat allows
  assert.equal(await page.locator(tid('chat-cmd-hint')).count(), 2);
  assert.match(await page.locator(tid('chat-cmd-hint')).first().textContent(), /\/tip @username amount \[asset id\]/);
  assert.match(await page.locator(tid('chat-cmd-hint')).nth(1).textContent(), /\/tip amount \[asset id\]/);
  assert.match(await page.textContent(tid('chat-cmd-hints')), /\/tip @alice 0\.01 36/);
  await shot(page, 'chatui-04c-commands');
  await page.fill(tid('chat-compose'), '/x');
  assert.ok(await page.locator(`${tid('chat-cmd-hints')}.hidden`).count(), 'not for other text');
  await page.fill(tid('chat-compose'), '/t');
  await page.locator(tid('chat-cmd-hint')).nth(1).click();
  assert.equal(await page.inputValue(tid('chat-compose')), '/tip ');
  assert.ok(await page.locator(`${tid('chat-cmd-hints')}.hidden`).count(), 'gone once chosen');
  await page.fill(tid('chat-compose'), '');
  await page.evaluate(() => document.querySelector('[data-testid="chat-compose"]').blur());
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
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="chat-msg"]').length === 30, null, { timeout: 10000 });

  // A file of mine on its way out: a bar under it with how much has gone, moving as pieces go.
  await page.evaluate(async (peer) => {
    const { openedChatVault } = await import('./lib/chat_vault.js');
    const { sendTracker } = await import('./screens/chat_rich_ui.js');
    const id = 'f'.repeat(31) + '1';
    window.__track = sendTracker(peer, id, () => {});
    window.__track.onProgress(0, 2);
    await openedChatVault().change(async (tx) => {
      const c = await tx.conv(peer);
      c.msgs.push({ id, dir: 'out', ts: Date.now(), body: '', state: 'sending', file: { f: 'e'.repeat(32), name: 'notes.pdf', mime: 'application/pdf', size: 30000, sha: 'ef'.repeat(32), n: 2 }, got: 2, done: true });
      tx.index.convs[peer] = { ...tx.index.convs[peer], lastTs: Date.now() };
    });
  }, PEER);
  await page.waitForSelector(tid('chat-send-progress'), { timeout: 15000 });
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  assert.equal(await page.getAttribute(tid('chat-send-progress'), 'aria-valuenow'), '0');
  await page.evaluate(() => window.__track.onProgress(1, 2));
  assert.equal(await page.getAttribute(tid('chat-send-progress'), 'aria-valuenow'), '50');
  assert.match(await page.textContent(tid('chat-send-progress')), /50%/);
  await sleep(500);
  await shot(page, 'chatui-05b-sending');

  // Someone's tip is their word: worded as a claim (here for someone else), never as money that arrived; a file
  // no longer kept says so.
  await page.evaluate(async (peer) => {
    const { openedChatVault } = await import('./lib/chat_vault.js');
    const id = (n) => n.toString(16).padStart(32, '0');
    const t0 = Date.now() - 60000;
    await openedChatVault().change(async (tx) => {
      const c = await tx.conv(peer);
      c.msgs.push({ id: id(200), dir: 'in', ts: t0, body: '', tip: { amount: '250000000', aid: 0, to: peer } });
      c.msgs.push({ id: id(201), dir: 'in', ts: t0 + 1, body: 'for the pizza', tip: { amount: '1500000000', aid: 36, to: `${'ee'.repeat(32)}00` } });
      c.msgs.push({ id: id(202), dir: 'in', ts: t0 + 2, body: '', file: { f: id(8), name: 'p.jpg', mime: 'image/jpeg', size: 30000, sha: 'cd'.repeat(32), n: 2 }, got: 0, dropped: true });
      tx.index.convs[peer] = { ...tx.index.convs[peer], lastTs: t0 + 2 };
    });
  }, PEER);
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="chat-tip"]').length === 2, null, { timeout: 15000 });
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const tipText = await page.locator(tid('chat-tip')).first().textContent();
  assert.match(tipText, /say/i, 'a tip shown to me is someone\'s word');
  const iconBox = await page.locator(`${tid('chat-tip')} svg`).first().boundingBox();
  assert.ok(iconBox.width <= 24, 'the tip icon is icon-sized');
  await shot(page, 'chatui-06-tips');
  // A tip addressed to this wallet: worded as their word, and a tap opens Activity, where what arrived is
  await page.evaluate(async (peer) => {
    const { openedChatVault } = await import('./lib/chat_vault.js');
    const { chatFor } = await import('./lib/chat.js');
    const { wallet } = await import('./lib/wallet.js');
    const mine = (await chatFor(wallet.session, { vault: async () => openedChatVault() }).me()).pk;
    await openedChatVault().change(async (tx) => {
      const c = await tx.conv(peer);
      c.msgs.push({ id: 'd'.repeat(32), dir: 'in', ts: Date.now(), body: '', tip: { amount: '1000000000', aid: 0, to: mine } });
      tx.index.convs[peer] = { ...tx.index.convs[peer], lastTs: Date.now() };
    });
  }, PEER);
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="chat-tip"]').length === 3, null, { timeout: 15000 });
  const mineCard = page.locator(`${tid('chat-tip')}.tip-open`);
  assert.equal(await mineCard.count(), 1, 'only the tip to me opens Activity');
  assert.match(await mineCard.textContent(), /Not checked/);
  await shot(page, 'chatui-06b-tip-to-me');
  await mineCard.click();
  await waitScreen(page, 'activity');
  // Back from that Activity returns to the chat the card was in
  await page.click('[data-nav="back"]');
  await waitScreen(page, 'chatThread');
  // A chat in the list: a long press (a right click here) offers Delete and Block without opening it.
  await page.evaluate(() => window.__campfire.go('messages'));
  await waitScreen(page, 'messages');
  await page.waitForSelector(tid('chat-row'), { timeout: 30000 });
  await page.locator(tid('chat-row')).first().click({ button: 'right' });
  await page.waitForSelector(tid('chat-row-delete'), { timeout: 10000 });
  // Block only where there is someone to block (a person with no name cannot write)
  const named = await page.locator(tid('chat-row')).first().getAttribute('data-name');
  assert.equal(await page.locator(tid('chat-row-block')).count(), named ? 1 : 0);
  await shot(page, 'chatui-07-row-menu');
  await page.keyboard.press('Escape');
  // the same thread in light, and on a desktop
  await page.evaluate(() => window.__campfire.go('settings'));
  await waitScreen(page, 'settings');
  await page.selectOption(tid('theme-select'), 'light');
  await page.evaluate((pk) => window.__campfire.go('chatThread', { pk, name: 'carol' }), PEER);
  await waitScreen(page, 'chatThread');
  await page.waitForSelector(tid('chat-tip'));
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await sleep(500);
  await shot(page, 'chatui-08-tips-light');
  await page.setViewportSize({ width: 1280, height: 800 });
  await sleep(500);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await shot(page, 'chatui-09-desktop');
});
