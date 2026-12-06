// The chat under a finger, in Chromium (an Android phone) and WebKit (an iPhone): long press, swipe to reply,
// double tap, the menu, reactions, Send. Each gesture is checked the way it feels: one menu (never two), nothing
// selected by a press, the bubble following the finger and easing back, the reaction popping in at once.
//   node --test test/e2e/chat_gestures.test.mjs            (both)
//   ENGINES=webkit node --test test/e2e/chat_gestures.test.mjs
// No money and no network peers: messages are put in this wallet's own vault; only the chat's sending of a
// reaction (which needs an @name on the chain) is stood in for, after the gesture, the save and the redraw.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { webkit, devices } from 'playwright-core';
import { startServer, launch, recordedPage, waitScreen, shot, sleep, PWA } from './harness.mjs';
import { createWallet, waitHome, waitSynced } from './flows.mjs';

const PORT = 8824;
const tid = (id) => `[data-testid="${id}"]`;
const PEER = `${'c3'.repeat(32)}01`;
const ENGINES = (process.env.ENGINES || 'chromium,webkit').split(',');
let tmp;
let srv;

test.before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'campfire-gestures-'));
  execFileSync(process.execPath, [join(PWA, 'tools', 'build.mjs'), '--out', join(tmp, 'dist'), '--quiet'], { cwd: PWA });
  srv = await startServer({ root: join(tmp, 'dist'), port: PORT });
});
test.after(async () => {
  if (srv) srv.stop();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

const PROFILES = {
  chromium: async () => {
    const browser = await launch();
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'en-GB', hasTouch: true, isMobile: true, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36' });
    return { browser, ctx };
  },
  webkit: async () => {
    const browser = await webkit.launch();
    const ctx = await browser.newContext({ ...devices['iPhone 15'], locale: 'en-GB' });
    return { browser, ctx };
  },
};

// Touches made in the page, as a finger makes them: steps of [type, x, y, waitAfterMs].
async function finger(page, sel, steps) {
  await page.evaluate(
    async ({ sel, steps }) => {
      const el = document.querySelector(sel);
      const r = el.getBoundingClientRect();
      const ox = r.left + Math.min(40, r.width / 2);
      const oy = r.top + r.height / 2;
      // Chromium makes touches with the Touch constructor; WebKit only with its older document.createTouch
      let modern = true;
      try {
        new Touch({ identifier: 7, target: el, clientX: 0, clientY: 0 });
      } catch {
        modern = false;
      }
      const touch = (x, y) => (modern ? new Touch({ identifier: 7, target: el, clientX: ox + x, clientY: oy + y, pageX: ox + x, pageY: oy + y + window.scrollY }) : document.createTouch(window, el, 7, ox + x + window.scrollX, oy + y + window.scrollY, ox + x, oy + y));
      const list = (...ts) => (modern ? ts : document.createTouchList(...ts));
      for (const [type, x, y, wait] of steps) {
        const t = touch(x, y);
        const on = type === 'touchend' ? list() : list(t);
        el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: on, targetTouches: on, changedTouches: list(t) }));
        if (wait) await new Promise((r) => setTimeout(r, wait));
      }
    },
    { sel, steps },
  );
}

const MSG = (n) => `[data-msg-id$=":${n.toString(16).padStart(32, '0')}"]`;
const overlays = (page) => page.evaluate(() => document.querySelectorAll('.overlay').length);
const closeSheets = (page) => page.evaluate(() => document.querySelectorAll('.overlay').forEach((o) => o.dispatchEvent(new Event('campfire:dismiss'))));

async function openThread(ctx, label) {
  const { page, rec } = await recordedPage(ctx, { label });
  await page.goto(srv.url);
  const password = `gest-${Math.random().toString(36).slice(2, 10)}`;
  await createWallet(page, { password });
  await waitHome(page, { timeout: 10 * 60000 });
  await page.evaluate(() => window.__campfire.go('messages'));
  await waitScreen(page, 'messages');
  // the get-a-name form shows once Messages has read the contract and opened this wallet's vault
  await page.waitForSelector(tid('chat-name'), { timeout: 10 * 60000 });
  await page.waitForFunction(async () => Boolean((await import('./lib/chat_vault.js')).openedChatVault()), null, { timeout: 10 * 60000, polling: 500 });
  await page.evaluate(async (peer) => {
    const { openedChatVault } = await import('./lib/chat_vault.js');
    const id = (n) => n.toString(16).padStart(32, '0');
    const t0 = Date.now() - 3600000;
    await openedChatVault().change(async (tx) => {
      const c = await tx.conv(peer);
      const { bodyHash } = await import('./lib/chat.js');
      for (let i = 1; i <= 14; i++) c.msgs.push({ id: id(i), dir: i % 2 ? 'in' : 'out', ts: t0 + i * 60000, body: `Message number ${i}, long enough to hold a finger on it comfortably`, ...(i % 2 ? {} : { state: 'delivered' }) });
      // a reply to the very first message, far up: its quote jumps there
      c.msgs.push({ id: id(15), dir: 'out', ts: t0 + 15 * 60000, body: 'Back to the first one', state: 'delivered', re: id(1), rh: await bodyHash(c.msgs[0].body), rf: peer });
      tx.index.convs[peer] = { name: 'carol', display: '', lastTs: t0 + 15 * 60000, lastText: 'x', lastDir: 'out', unread: 0 };
    });
    // Stands in for the chain only: this test wallet has no @name, so a reaction could not be signed or sent.
    // The rest is the app's own: the gesture, the save in the vault, the redraw.
    const { chatFor } = await import('./lib/chat.js');
    const { wallet } = await import('./lib/wallet.js');
    const svc = chatFor(wallet.session, { vault: async () => openedChatVault() });
    svc.react = async (conv, m, emoji, { saved } = {}) => {
      await openedChatVault().change(async (tx) => {
        const x = (await tx.conv(conv)).msgs.find((y) => y.id === m.id && y.dir === m.dir);
        x.reacts = { ...(x.reacts || {}) };
        if (emoji) x.reacts.me = emoji;
        else delete x.reacts.me;
      });
      window.__reacted = [...(window.__reacted || []), emoji];
      if (saved) saved();
    };
  }, PEER);
  await page.evaluate((pk) => window.__campfire.go('chatThread', { pk, name: 'carol' }), PEER);
  await waitScreen(page, 'chatThread');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="chat-msg"]').length === 15, null, { timeout: 30000 });
  // a chat opens at its newest messages, and stays there while it grows (here the "no name" note comes later)
  await sleep(1500);
  const at = await page.evaluate(() => [Math.round(window.innerHeight + window.scrollY), document.documentElement.scrollHeight]);
  assert.ok(at[0] >= at[1] - 4, `${label}: opens at the newest messages (${at})`);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await sleep(400);
  return { page, rec, password };
}

for (const engine of ENGINES) {
  test(`gestures in ${engine}: long press, swipe, double tap, menu, Send`, { timeout: 20 * 60000 }, async () => {
    const { browser, ctx } = await PROFILES[engine]();
    try {
      const { page, rec } = await openThread(ctx, `gestures-${engine}`);
      const ios = engine === 'webkit';
      // Android's Vibration API, counted (an iPhone has none: its ticks come from the native switches)
      await page.evaluate(() => {
        window.__buzz = [];
        if (navigator.vibrate) navigator.vibrate = (ms) => (window.__buzz.push(ms), true);
      });
      assert.equal(await page.evaluate(() => typeof navigator.vibrate === 'function'), !ios, `${engine}: the Vibration API is there on Android only`);

      // Touch screens: a press selects nothing in a bubble, shows no system callout, flashes no grey.
      const css = await page.evaluate((sel) => {
        const s = getComputedStyle(document.querySelector(sel));
        return { hoverNone: matchMedia('(hover: none)').matches, select: s.userSelect || s.webkitUserSelect, callout: s.webkitTouchCallout || '' };
      }, MSG(9));
      if (css.hoverNone) assert.equal(css.select, 'none', `${engine}: bubbles are not selectable by a press`);

      // 1. A long press with a finger's natural tremble (3 px) opens one menu, slid up, with nothing selected.
      await finger(page, MSG(9), [['touchstart', 0, 0, 200], ['touchmove', 2, 1, 0], ['touchmove', 3, -2, 0]]);
      assert.ok(await page.locator(`${MSG(9)}.pressing`).count(), `${engine}: the bubble gives under the finger`);
      await sleep(400);
      // an iPhone: the menu opens with a switch under the finger, for its lift's tick; gone soon after the lift
      assert.equal(await page.locator('.tick-arm').count(), ios ? 1 : 0, `${engine}: a lift switch on an iPhone only`);
      await finger(page, MSG(9), [['touchend', 3, -2, 0]]);
      await page.waitForSelector('.overlay .sheet.msg-menu', { timeout: 3000 });
      await sleep(500);
      assert.equal(await page.locator('.tick-arm').count(), 0, `${engine}: the lift switch never stays over the menu`);
      assert.equal(await overlays(page), 1, `${engine}: one menu`);
      assert.equal(await page.evaluate(() => String(window.getSelection())), '', `${engine}: nothing selected`);
      assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.overlay > .sheet')).animationName), 'sheet-in', `${engine}: the menu slides up`);
      assert.equal(await page.locator(`${MSG(9)}.pressing`).count(), 0, 'the bubble is back to its size');
      await sleep(350);
      await shot(page, `gestures-${engine}-01-menu`);
      // reactions in the menu: on an iPhone each lies over a native switch (a tap ticks); elsewhere none
      assert.equal(await page.locator(`${tid('chat-react-pick')} .tick-switch`).count() > 0, ios, `${engine}: iPhone switches only on an iPhone`);
      // choosing one from the menu: through the switch on an iPhone, the tap still reacts
      await page.locator(tid('chat-react-pick')).nth(1).tap();
      await page.waitForFunction((sel) => document.querySelector(`${sel} .react.mine`), MSG(9), { timeout: 5000 });
      assert.match(await page.textContent(`${MSG(9)} .react.mine`), /❤️/);
      assert.equal(await overlays(page), 0, 'the menu closed');

      // 2. The browser's own long-press menu event (Android) on top of the timer: still one menu.
      await finger(page, MSG(7), [['touchstart', 0, 0, 600]]);
      await page.evaluate((sel) => document.querySelector(sel).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })), MSG(7));
      await finger(page, MSG(7), [['touchend', 0, 0, 0]]);
      await sleep(300);
      assert.equal(await overlays(page), 1, `${engine}: a long press and the system's menu event make one menu`);
      await closeSheets(page);
      await sleep(200);

      // A long press held a long time (3.6 s): on an iPhone the switch is still under the finger at the lift,
      // so the lift's tap can never land on a row of the menu that opened there
      await finger(page, MSG(7), [['touchstart', 0, 0, 3600]]);
      assert.equal(await page.locator('.tick-arm').count(), ios ? 1 : 0, `${engine}: still a switch after a long hold`);
      await finger(page, MSG(7), [['touchend', 0, 0, 0]]);
      await sleep(500);
      assert.equal(await page.locator('.tick-arm').count(), 0, `${engine}: gone after the lift`);
      assert.equal(await overlays(page), 1, `${engine}: the menu is still open`);
      await closeSheets(page);
      await sleep(200);

      // 3. A press that moves (a scroll) is not a long press.
      await finger(page, MSG(7), [['touchstart', 0, 0, 150], ['touchmove', 0, 20, 600], ['touchend', 0, 20, 0]]);
      await sleep(200);
      assert.equal(await overlays(page), 0, `${engine}: a scroll opens no menu`);

      // 4. Swipe left: the bubble follows the finger, the arrow arms past the reply point, a rubber band beyond,
      // and letting go replies and eases back.
      const moves = [];
      for (let d = 8; d <= 200; d += 8) moves.push(['touchmove', -d, 0, 8]);
      await finger(page, MSG(11), [['touchstart', 0, 0, 0], ...moves.slice(0, 9)]);
      await sleep(50);
      const mid = await page.evaluate((sel) => ({ swiping: document.querySelector(sel).classList.contains('swiping'), armed: Boolean(document.querySelector(`${sel} .swipe-reply.armed`)), x: new DOMMatrix(getComputedStyle(document.querySelector(sel)).transform).m41 }), MSG(11));
      assert.ok(mid.swiping && mid.armed, `${engine}: armed at 72 px (${JSON.stringify(mid)})`);
      assert.ok(mid.x <= -56 && mid.x >= -72, `${engine}: follows the finger (${mid.x})`);
      await shot(page, `gestures-${engine}-02-swipe-armed`);
      await finger(page, MSG(11), moves.slice(9));
      await sleep(50);
      const far = await page.evaluate((sel) => new DOMMatrix(getComputedStyle(document.querySelector(sel)).transform).m41, MSG(11));
      assert.ok(far >= -96 && far < -56, `${engine}: a rubber band past the reply point (${far} at 200 px)`);
      await finger(page, MSG(11), [['touchend', -200, 0, 0]]);
      await page.waitForSelector(tid('chat-reply-bar'), { timeout: 3000 });
      assert.match(await page.textContent(tid('chat-reply-bar')), /Message number 11/);
      await sleep(400);
      assert.equal(await page.evaluate((sel) => getComputedStyle(document.querySelector(sel)).transform, MSG(11)), 'none', `${engine}: eased back into place`);
      // a swipe that stops short of the reply point does not reply
      await page.click(`${tid('chat-reply-bar')} button`);
      await finger(page, MSG(11), [['touchstart', 0, 0, 0], ['touchmove', -10, 0, 8], ['touchmove', -30, 0, 8], ['touchmove', -40, 0, 8], ['touchend', -40, 0, 0]]);
      await sleep(200);
      assert.equal(await page.locator(tid('chat-reply-bar')).count(), 0, `${engine}: a short swipe does not reply`);
      // a vertical drag is a scroll, never a swipe
      await finger(page, MSG(11), [['touchstart', 0, 0, 0], ['touchmove', -6, 20, 8], ['touchmove', -30, 60, 8], ['touchmove', -80, 90, 8], ['touchend', -80, 90, 0]]);
      await sleep(200);
      assert.equal(await page.locator(tid('chat-reply-bar')).count(), 0, `${engine}: a scroll does not reply`);

      // 5. Double tap: the favourite (👍) bursts out where the finger was and pops in under the bubble; again takes it back.
      await page.evaluate(() => (window.__reacted = []));
      const b13 = await page.locator(`${MSG(13)} .text`).boundingBox();
      const [x, y] = [b13.x + 30, b13.y + b13.height / 2];
      const buzzBefore = await page.evaluate(() => window.__buzz.length);
      await page.touchscreen.tap(x, y);
      await sleep(60);
      // an iPhone: after the first tap a native switch waits under the finger for the second (its tick)
      assert.equal(await page.locator('.tick-arm').count(), ios ? 1 : 0, `${engine}: a switch waits under the finger on an iPhone only`);
      await sleep(30);
      await page.touchscreen.tap(x, y);
      await page.waitForSelector('.react-burst', { timeout: 3000 });
      assert.equal(await page.locator('.tick-arm').count(), 0, `${engine}: the switch is gone once used`);
      if (!ios) assert.ok((await page.evaluate(() => window.__buzz.length)) > buzzBefore, `${engine}: a double tap buzzes`);
      await page.waitForFunction((sel) => document.querySelector(`${sel} .react.mine.pop`), MSG(13), { timeout: 3000 });
      await sleep(120);
      await shot(page, `gestures-${engine}-03-double-tap`);
      assert.deepEqual(await page.evaluate(() => window.__reacted), ['👍'], `${engine}: one reaction for one double tap`);
      await sleep(900);
      assert.equal(await page.locator('.react-burst').count(), 0, 'the burst is gone after its moment');
      await page.touchscreen.tap(x, y);
      await sleep(90);
      await page.touchscreen.tap(x, y);
      await page.waitForFunction((sel) => !document.querySelector(`${sel} .react.mine`), MSG(13), { timeout: 3000 });
      assert.deepEqual(await page.evaluate(() => window.__reacted), ['👍', ''], `${engine}: double tap again takes it back`);
      // two slow taps are two taps, not a double tap
      await page.touchscreen.tap(x, y);
      await sleep(500);
      await page.touchscreen.tap(x, y);
      await sleep(300);
      assert.equal(await page.evaluate(() => window.__reacted.length), 2, `${engine}: slow taps do not react`);

      // 6. A reaction chip: a tap takes mine back (through the iPhone switch too).
      await page.locator(`${MSG(9)} .react.mine`).tap();
      await page.waitForFunction((sel) => !document.querySelector(`${sel} .react.mine`), MSG(9), { timeout: 3000 });

      // Felt where a phone can: Android buzzed for the long press, the swipe's reply point and the double tap
      if (!ios) assert.ok((await page.evaluate(() => window.__buzz.length)) >= 4, `${engine}: buzzes (${await page.evaluate(() => JSON.stringify(window.__buzz))})`);
      // every tap target in the chat carries the iPhone switch on an iPhone, none elsewhere
      assert.equal(await page.locator(`${tid('chat-attach')} .tick-switch`).count(), ios ? 1 : 0, `${engine}: + ticks on an iPhone`);
      // A quote's tap scrolls up to the message it quotes, and the chat does not pull back down
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await sleep(300);
      await page.locator(`${MSG(15)} [data-testid="chat-quote"]`).tap();
      await sleep(1800);
      const up = await page.evaluate(() => [Math.round(window.innerHeight + window.scrollY), document.documentElement.scrollHeight]);
      assert.ok(up[0] < up[1] - 200, `${engine}: stays at the quoted message (${up})`);
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await sleep(300);
      // 7. Send keeps the keyboard's box focused (no keyboard drop and come back), and on an iPhone ticks.
      // (the box and Send are off for a wallet with no @name yet: switched on for this check)
      await page.evaluate(() => document.querySelectorAll('[data-testid="chat-compose"], [data-testid="chat-send"]').forEach((x) => (x.disabled = false)));
      await page.locator(tid('chat-compose')).tap();
      await page.fill(tid('chat-compose'), 'hello');
      assert.equal(await page.locator(`${tid('chat-send')} .tick-switch`).count(), ios ? 1 : 0, `${engine}: Send ticks on an iPhone only`);
      const before = await page.evaluate(() => window.__buzz.length);
      await page.locator(tid('chat-send')).tap();
      await sleep(300);
      if (!ios) assert.ok((await page.evaluate(() => window.__buzz.length)) > before, `${engine}: Send buzzes`);
      assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.dataset.testid), 'chat-compose', `${engine}: the box keeps its focus after Send`);

      // 8. "/" lists /tip; a tap writes it.
      await page.fill(tid('chat-compose'), '/');
      await page.waitForSelector(`${tid('chat-cmd-hints')}:not(.hidden)`, { timeout: 3000 });
      assert.match(await page.locator(tid('chat-cmd-hint')).first().textContent(), /\/tip @username amount \[asset id\]/);
      await page.locator(tid('chat-cmd-hint')).nth(1).tap();
      assert.equal(await page.inputValue(tid('chat-compose')), '/tip ');
      // Enter with the list open writes the first command, the whole form with this chat's person filled in; it
      // never sends "/" as a message
      await page.fill(tid('chat-compose'), '/');
      await page.waitForSelector(`${tid('chat-cmd-hints')}:not(.hidden)`, { timeout: 3000 });
      await page.evaluate(() => document.querySelectorAll('.toast').forEach((x) => x.remove()));
      await shot(page, `gestures-${engine}-04-commands`);
      await page.locator(tid('chat-compose')).press('Enter');
      assert.equal(await page.inputValue(tid('chat-compose')), '/tip @carol ');
      // Esc closes the list (until the text changes)
      await page.fill(tid('chat-compose'), '/');
      await page.waitForSelector(`${tid('chat-cmd-hints')}:not(.hidden)`, { timeout: 3000 });
      await page.locator(tid('chat-compose')).press('Escape');
      assert.equal(await page.locator(`${tid('chat-cmd-hints')}.hidden`).count(), 1, `${engine}: Esc closes the list`);
      await page.locator(tid('chat-compose')).press('t');
      await page.waitForSelector(`${tid('chat-cmd-hints')}:not(.hidden)`, { timeout: 3000 });
      assert.equal(await page.locator('[data-testid="chat-msg"]', { hasText: /^\/$/ }).count(), 0, 'no "/" message');

      assert.deepEqual(rec.errors, [], `${engine}: no page errors`);
      // (WebKit reports one refused "<style>body {}</style>" per page.screenshot(): Playwright's own caret-hiding
      // style, not the app's; seen on a blank page too)
      const csp = rec.csp.filter((m) => !(ios && /^Refused to apply a stylesheet/.test(m)));
      assert.deepEqual(csp, [], `${engine}: no CSP violations`);
    } finally {
      await browser.close();
    }
  });
}

// A computer: a mouse and a keyboard. Enter sends a real message (here it reaches the "choose your @name" note,
// this wallet having none), Enter with the "/" list open writes the command instead, Esc closes the list and keeps
// the reply being written, a double click reacts, a right click opens one menu.
test('a computer: keyboard and mouse in a chat', { timeout: 20 * 60000 }, async () => {
  const browser = await launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-GB' });
  try {
    const { page, rec } = await openThread(ctx, 'gestures-desktop');
    assert.equal(await page.evaluate(() => matchMedia('(pointer: fine)').matches), true);
    await page.evaluate(() => document.querySelectorAll('[data-testid="chat-compose"], [data-testid="chat-send"]').forEach((x) => (x.disabled = false)));
    const box = page.locator(tid('chat-compose'));
    // Enter on a real message sends it (the note proves send() ran)
    await box.fill('hello there');
    await box.press('Enter');
    await page.waitForFunction(() => /@name/.test(document.querySelector('.toast')?.textContent || ''), null, { timeout: 5000 });
    // a reply, then "/" and Esc: the list closes, the reply stays
    await page.locator(MSG(13)).click({ button: 'right' });
    await page.click(tid('chat-reply'));
    await page.waitForSelector(tid('chat-reply-bar'));
    await box.fill('/');
    await page.waitForSelector(`${tid('chat-cmd-hints')}:not(.hidden)`, { timeout: 3000 });
    await box.press('Escape');
    assert.equal(await page.locator(`${tid('chat-cmd-hints')}.hidden`).count(), 1, 'Esc closes the list');
    assert.equal(await page.locator(tid('chat-reply-bar')).count(), 1, 'and keeps the reply');
    // Enter with the list open writes the command (to whoever wrote the message answered: the short form first?
    // no: the whole form first) and sends nothing
    await box.fill('/t');
    await page.waitForSelector(`${tid('chat-cmd-hints')}:not(.hidden)`, { timeout: 3000 });
    await box.press('Enter');
    assert.match(await box.inputValue(), /^\/tip @/);
    // an unfinished tip is said, not posted
    await page.evaluate(() => document.querySelectorAll('.toast').forEach((x) => x.remove()));
    await box.fill('/tip alice 2');
    await box.press('Enter');
    await page.waitForFunction(() => /Nothing was sent/.test(document.querySelector('.toast')?.textContent || ''), null, { timeout: 5000 });
    // Esc again (list closed) cancels the reply, as before
    await box.fill('');
    await box.press('Escape');
    assert.equal(await page.locator(tid('chat-reply-bar')).count(), 0, 'Esc cancels the reply when no list is open');
    // a double click reacts, once; a right click opens one menu
    await page.evaluate(() => (window.__reacted = []));
    await page.locator(`${MSG(11)} .text`).dblclick();
    await page.waitForFunction((sel) => document.querySelector(`${sel} .react.mine`), MSG(11), { timeout: 3000 });
    assert.deepEqual(await page.evaluate(() => window.__reacted), ['👍']);
    await page.locator(MSG(9)).click({ button: 'right' });
    await page.waitForSelector('.overlay .sheet.msg-menu');
    assert.equal(await overlays(page), 1);
    assert.deepEqual(rec.errors, [], 'no page errors');
    assert.deepEqual(rec.csp, [], 'no CSP violations');
  } finally {
    await browser.close();
  }
});

// A tip from a chat: "/tip" fills the wallet's own Send; after the review and the password, the wallet goes back to
// the chat it began in (not a payment screen), says the tip is on its way, and the chat is told of it. Stood in
// for: the money moving (wallet.send) and the chain's answers about names; the screens, the review, the password
// and the way back are the app's own.
test('a tip returns to the chat it began in', { timeout: 25 * 60000 }, async () => {
  const browser = await launch();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'en-GB', hasTouch: true, isMobile: true });
  try {
    const { page, rec, password } = await openThread(ctx, 'gestures-tip');
    const ADDR = '3f25d94eac4a95f4ff2b764f844aa588254982c6bcc83e02f157218d698c9df9477';
    await page.evaluate(async ({ peer, addr }) => {
      const { chatFor } = await import('./lib/chat.js');
      const { wallet } = await import('./lib/wallet.js');
      const { openedChatVault } = await import('./lib/chat_vault.js');
      const svc = chatFor(wallet.session, { vault: async () => openedChatVault() });
      svc.lookupPk = async (pk) => (pk === peer ? { pk: peer, name: 'carol', addr } : null);
      window.__posted = [];
      svc.post = async (conv, opts) => {
        window.__posted.push({ conv, tip: opts.tip && { amount: opts.tip.amount, to: opts.tip.to, txId: opts.tip.txId } });
        // kept as the real post keeps it: a message of mine carrying the tip
        await openedChatVault().change(async (tx) => {
          (await tx.conv(conv)).msgs.push({ id: 'e'.repeat(32), dir: 'out', ts: Date.now(), body: '', state: 'sent', tip: { amount: opts.tip.amount, aid: 0, to: opts.tip.to, txId: opts.tip.txId } });
        });
        return { id: 'e'.repeat(32), state: 'sent' };
      };
      wallet.txStatus = async (id) => ({ txId: id, status: 1, fee: 100000, receiver: addr, value: 10000, income: false });
      window.__sends = 0;
      wallet.send = async () => (window.__sends++, 'ab'.repeat(16));
    }, { peer: PEER, addr: ADDR });
    await page.evaluate(() => document.querySelectorAll('[data-testid="chat-compose"], [data-testid="chat-send"]').forEach((x) => (x.disabled = false)));
    await page.fill(tid('chat-compose'), '/tip 0.0001');
    await page.locator(tid('chat-send')).tap();
    await waitScreen(page, 'send');
    assert.equal(await page.inputValue(tid('send-amount')), '0.0001', 'the tip fills Send');
    // the review (as Send opens it once the amount and fee are checked: this wallet holds nothing to check against)
    await page.evaluate((addr) => window.__campfire.go('review', { address: addr, amount: 10000n, fee: 100000n, assetId: 0, type: 'regular' }), ADDR);
    await waitScreen(page, 'review');
    assert.match(await page.textContent(tid('review-chat-tip')), /back in the chat/);
    assert.equal(await page.evaluate(() => window.__sends), 0, 'nothing sent before the approval');
    await waitSynced(page);
    await page.click(tid('confirm-send'));
    await page.waitForSelector(tid('auth-pw'), { timeout: 20000 });
    await page.fill(tid('auth-pw'), password);
    await page.click(tid('auth-submit'));
    // back in the chat it began in, with a word that it is on its way
    await waitScreen(page, 'chatThread', 20000);
    assert.equal(await page.evaluate(() => window.__sends), 1, 'sent once, after the password');
    await page.waitForFunction(() => /on its way/.test(document.querySelector('.toast')?.textContent || ''), null, { timeout: 5000 });
    await page.waitForFunction(() => window.__posted.length === 1, null, { timeout: 10000 });
    assert.deepEqual(await page.evaluate(() => window.__posted[0]), { conv: PEER, tip: { amount: '10000', to: PEER, txId: 'ab'.repeat(16) } }, 'the chat is told of it');
    // at the newest messages, where the tip's card appears (not at the top of the chat)
    await sleep(1200);
    const at = await page.evaluate(() => [Math.round(window.innerHeight + window.scrollY), document.documentElement.scrollHeight]);
    assert.ok(at[0] >= at[1] - 4, `the chat is shown at its newest messages (${at})`);
    // Back from the chat goes to the list of chats, not to Send or the review
    assert.deepEqual(await page.evaluate(() => window.__campfire.backStack()), ['home', 'messages']);
    // its card is drawn at once (the chat is told), and a tap on it opens the payment: status, and Cancel while waiting
    await page.waitForSelector(tid('chat-tip'), { timeout: 3000 });
    await shot(page, 'gestures-tip-back-in-chat');
    await page.locator(tid('chat-tip')).tap();
    await waitScreen(page, 'txStatus', 10000);
    await page.goBack().catch(() => {});

    assert.deepEqual(rec.errors, [], 'no page errors');
  } finally {
    await browser.close();
  }
});
