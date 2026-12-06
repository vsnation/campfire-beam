// A reload of the tab (a pull down to refresh) keeps the wallet open, on the screen it was on, as
// long as the auto-lock would not have locked it: asleep or unused for the chosen minutes means the password,
// and so do a lock, and a freshly opened app. What the tab keeps never holds the password in the clear, and the
// key to it is in no storage (only the loader's memory).
//   node --test test/e2e/session_resume.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer, launch, recordedPage, waitScreen, sleep, PWA } from './harness.mjs';
import { createWallet, waitHome, unlockWithPassword, lock } from './flows.mjs';

const PORT = 8826;
const KEY = 'beam.resume.v1';
let tmp;
let srv;
let browser;

test.before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'campfire-resume-'));
  execFileSync(process.execPath, [join(PWA, 'tools', 'build.mjs'), '--out', join(tmp, 'dist'), '--quiet'], { cwd: PWA });
  srv = await startServer({ root: join(tmp, 'dist'), port: PORT });
  browser = await launch();
});
test.after(async () => {
  if (browser) await browser.close();
  if (srv) srv.stop();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

const screenNow = (page) => page.evaluate(() => document.getElementById('app').dataset.screen);
// After a reload: the first screen that is not a passing one (the app's own start).
async function landed(page, timeout = 120000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const s = await screenNow(page).catch(() => null);
    if (s && s !== 'install') return s;
    await sleep(200);
  }
  throw new Error('no screen after the reload');
}
const kept = (page) => page.evaluate((k) => sessionStorage.getItem(k), KEY);
const age = (page, field, ms) => page.evaluate(({ k, field, ms }) => {
  const v = JSON.parse(sessionStorage.getItem(k));
  v[field] = Date.now() - ms;
  if (field === 'activeAt') v.hiddenAt = null;
  sessionStorage.setItem(k, JSON.stringify(v));
}, { k: KEY, field, ms });

test('a reload keeps the wallet open within the auto-lock time, and only then', { timeout: 30 * 60000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'en-GB', hasTouch: true, isMobile: true });
  const { page, rec } = await recordedPage(ctx, { label: 'resume' });
  const password = `resume-${Math.random().toString(36).slice(2, 10)}`;
  await page.goto(srv.url);
  await createWallet(page, { password });
  await waitHome(page, { timeout: 10 * 60000 });

  // what the tab keeps: never the password in the clear
  const stored = await kept(page);
  assert.ok(stored, 'the open session is kept for a reload');
  assert.ok(!stored.includes(password), 'not the password');
  const parsed = JSON.parse(stored);
  for (const k of Object.keys(parsed)) assert.ok(['walletId', 'tab', 'iv', 'ct', 'activeAt', 'hiddenAt', 'leftAt', 'route'].includes(k), `nothing else kept (${k})`);
  // the key that opens it is in no storage at all: only in the loader's memory
  assert.deepEqual(await page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name).filter((n) => /resume/i.test(n))), [], 'no key in IndexedDB');
  assert.equal(await page.evaluate(() => Object.keys(localStorage).filter((k) => /resume/i.test(k)).length), 0, 'nor in localStorage');

  // 1. a reload on Home: Home again, no password
  await page.reload();
  assert.equal(await landed(page), 'home', 'a reload keeps it open');

  // 2. a reload in Messages: Messages again
  await page.evaluate(() => window.__campfire.go('messages'));
  await waitScreen(page, 'messages');
  await page.reload();
  assert.equal(await landed(page), 'messages', 'on the screen it was on');

  // 3. unused 4 of the 5 minutes: still open after a reload
  await age(page, 'activeAt', 4 * 60000);
  await page.reload();
  assert.equal(await landed(page), 'messages', 'within the auto-lock time it stays open');

  // 4. unused longer than the auto-lock time: the password
  await age(page, 'activeAt', 6 * 60000);
  await page.reload();
  assert.equal(await landed(page), 'unlock', 'unused for longer than the auto-lock: locked');
  assert.equal(await kept(page), null, 'and nothing is kept any more');
  await unlockWithPassword(page, password);
  await waitHome(page, { timeout: 5 * 60000 });

  // 5. out of sight (the phone asleep) longer than the auto-lock time: the password
  await age(page, 'hiddenAt', 6 * 60000);
  await page.reload();
  assert.equal(await landed(page), 'unlock', 'asleep for longer than the auto-lock: locked');
  await unlockWithPassword(page, password);
  await waitHome(page, { timeout: 5 * 60000 });

  // 5b. the same address loaded again, not by a reload (opened anew, a closed tab brought back): the password
  await page.goto(srv.url);
  assert.equal(await landed(page), 'unlock', 'not a reload: locked');
  await unlockWithPassword(page, password);
  await waitHome(page, { timeout: 5 * 60000 });

  // 5c. the loader no longer has the key (the browser stopped it: the app closed or asleep): the password
  await page.evaluate((k) => new Promise((res) => {
    const v = JSON.parse(sessionStorage.getItem(k));
    const ch = new MessageChannel();
    ch.port1.onmessage = () => res();
    navigator.serviceWorker.controller.postMessage({ type: 'resume-drop', tab: v.tab }, [ch.port2]);
  }), KEY);
  await page.reload();
  assert.equal(await landed(page), 'unlock', 'without the key in memory there is nothing to open');
  await unlockWithPassword(page, password);
  await waitHome(page, { timeout: 5 * 60000 });

  // 6. a lock: the password after a reload, nothing kept
  await lock(page);
  assert.equal(await kept(page), null, 'a lock forgets it');
  await page.reload();
  assert.equal(await landed(page), 'unlock', 'locked stays locked');
  await unlockWithPassword(page, password);
  await waitHome(page, { timeout: 5 * 60000 });

  // 7. the app opened afresh (the tab closed, a new one): the password
  await page.close();
  const fresh = await ctx.newPage();
  await fresh.goto(srv.url);
  assert.equal(await landed(fresh), 'unlock', 'a new tab or a reopened app asks for the password');

  assert.deepEqual(rec.errors, [], 'no page errors');
  await ctx.close();
});
