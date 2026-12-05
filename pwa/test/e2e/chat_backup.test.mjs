// Chats in a file, in the real app (no money, no name needed): Settings -> Backup -> Chats.
//   node --test test/e2e/chat_backup.test.mjs
// A chats file made here with the app's own code is brought in through the file picker: a wrong password
// is refused (after the wallet's own password), the right one shows what is in it, "Add these chats" adds them, and a second time adds nothing.
// Then the chats are saved to a file (the wallet's password first, a weak file password refused), and that
// file, opened here with the chosen password, holds the same chats. Screens photographed light and dark.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer, launch, recordedPage, waitScreen, shot, sleep, PWA } from './harness.mjs';
import { createWallet, waitHome } from './flows.mjs';
import { sealChats, readChatsFile, openChats } from '../../src/lib/chat_backup.js';

const PORT = 8822;
const tid = (id) => `[data-testid="${id}"]`;
const WALLET_PW = `chats-${Math.random().toString(36).slice(2, 10)}`;
const FILE_PW = `pelican-${Math.random().toString(36).slice(2, 10)}-river`;
const A = `${'a1'.repeat(32)}00`;
const id = (n) => n.toString(16).padStart(32, '0');
const T0 = Date.now() - 3600000;

let tmp, srv, browser;

test.before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'campfire-chats-'));
  execFileSync(process.execPath, [join(PWA, 'tools', 'build.mjs'), '--out', join(tmp, 'dist'), '--quiet'], { cwd: PWA });
  srv = await startServer({ root: join(tmp, 'dist'), port: PORT });
  browser = await launch();
});
test.after(async () => {
  if (browser) await browser.close();
  if (srv) srv.stop();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

const openBackup = async (page) => {
  await page.evaluate(() => window.__campfire.go('backup'));
  await waitScreen(page, 'backup');
  await page.locator(tid('chats-card')).scrollIntoViewIfNeeded();
};

// The app's own light/dark setting (lib/theme.js puts it on <html data-theme>), not the system's.
const both = async (page, name) => {
  for (const scheme of ['light', 'dark']) {
    await page.evaluate((s) => {
      document.documentElement.dataset.theme = s;
    }, scheme);
    await sleep(250);
    await shot(page, `chats-${name}-${scheme}`);
  }
};

test('chats in a file: brought in with its password, nothing added twice, saved again under a new one', { timeout: 15 * 60000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 2, locale: 'en-GB', acceptDownloads: true });
  const { page } = await recordedPage(ctx, { label: 'chats' });
  await page.goto(srv.url);
  await createWallet(page, { password: WALLET_PW });
  await waitHome(page, { timeout: 10 * 60000 });

  // A file from "the old device"
  const file = join(tmp, 'beam-pwa-chats-old.json');
  const old = {
    v: 1,
    convs: [{ pk: A, name: 'alice', display: '', msgs: [
      { id: id(1), dir: 'out', ts: T0, body: 'Hi Alice, moving to my new phone', state: 'delivered' },
      { id: id(2), dir: 'in', ts: T0 + 60000, body: 'See you there 👋', acked: true },
    ] }],
    blocked: {},
  };
  writeFileSync(file, await sealChats(old, FILE_PW));

  await openBackup(page);
  await both(page, '01-card');
  const card = await page.textContent(tid('chats-card'));
  assert.match(card, /kept only on this device/);

  // Bring it in: the wallet's password first (an unlocked phone is not enough), then the file's (a wrong one first)
  await page.setInputFiles(tid('chats-file'), file);
  await page.waitForSelector(tid('chats-import-wallet-pw'));
  await page.fill(tid('chats-import-wallet-pw'), WALLET_PW);
  await page.click(tid('chats-import-continue'));
  await page.waitForSelector(tid('chats-file-pw'), { timeout: 60000 });
  await both(page, '02-password');
  await page.fill(tid('chats-file-pw'), 'not the password at all');
  await page.click(tid('chats-open'));
  await page.waitForFunction(() => /didn't open the file/.test(document.querySelector('.sheet')?.textContent || ''), null, { timeout: 120000 });
  await page.fill(tid('chats-file-pw'), FILE_PW);
  await page.click(tid('chats-open'));
  await page.waitForSelector(tid('chats-preview'), { timeout: 120000 });
  assert.equal((await page.textContent(tid('chats-preview'))).trim(), 'Chats: 1 · Messages: 2');
  await both(page, '03-preview');
  await page.click(tid('chats-add'));
  await page.waitForSelector(tid('chats-added'), { timeout: 60000 });
  assert.equal((await page.textContent(tid('chats-added'))).trim(), 'Added. Chats: 1 · Messages: 2');
  await both(page, '04-added');
  await page.keyboard.press('Escape');

  // In the chat, each message from the file keeps a file mark, so it never passes for one that arrived here
  await page.evaluate((pk) => window.__campfire.go('chatThread', { pk, name: 'alice' }), A);
  await waitScreen(page, 'chatThread');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="chat-msg"]').length === 2, null, { timeout: 30000 });
  assert.equal(await page.locator(tid('chat-imported')).count(), 2);
  assert.equal(await page.locator(tid('chat-retry')).count(), 0, 'no "Try again" on history from a file');
  await both(page, '04b-thread');

  // The same file again adds nothing
  await openBackup(page);
  await page.setInputFiles(tid('chats-file'), file);
  await page.fill(tid('chats-import-wallet-pw'), WALLET_PW);
  await page.click(tid('chats-import-continue'));
  await page.waitForSelector(tid('chats-file-pw'), { timeout: 60000 });
  await page.fill(tid('chats-file-pw'), FILE_PW);
  await page.click(tid('chats-open'));
  await page.click(tid('chats-add'), { timeout: 120000 });
  await page.waitForSelector(tid('chats-added'), { timeout: 60000 });
  assert.equal((await page.textContent(tid('chats-added'))).trim(), 'Everything in this file is already here.');
  await page.keyboard.press('Escape');

  // A file that is not a chats file says so, before any password
  const junk = join(tmp, 'notes.json');
  writeFileSync(junk, JSON.stringify({ hello: 'world' }));
  await openBackup(page);
  await page.setInputFiles(tid('chats-file'), junk);
  await page.waitForFunction(() => /not a Beam PWA chats file/.test(document.querySelector('.sheet')?.textContent || ''), null, { timeout: 30000 });
  await page.keyboard.press('Escape');

  // Save them again: the wallet's password, then a password for the file (a weak one refused)
  await openBackup(page);
  await page.click(tid('chats-save'));
  await page.fill(tid('chats-pw'), WALLET_PW);
  await page.click(tid('chats-continue'));
  await page.waitForSelector(tid('chats-pw1'), { timeout: 60000 });
  await page.fill(tid('chats-pw1'), '12345678901');
  await page.fill(tid('chats-pw2'), '12345678901');
  await page.click(tid('chats-seal'));
  await page.waitForSelector('.sheet .notice', { timeout: 10000 });
  await both(page, '05-choose');
  const NEW_PW = `heron-${Math.random().toString(36).slice(2, 10)}-lake`;
  await page.fill(tid('chats-pw1'), NEW_PW);
  await page.fill(tid('chats-pw2'), NEW_PW);
  await page.click(tid('chats-seal'));
  await page.waitForSelector(tid('chats-save-file'), { timeout: 120000 });
  assert.match(await page.textContent(tid('chats-file-what')), /^Chats: 1 · Messages: 2 · /);
  assert.match(await page.textContent(tid('chats-file-name')), /^beam-pwa-chats-\d{4}-\d{2}-\d{2}\.json$/);
  await both(page, '06-ready');
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), page.click(tid('chats-save-file'))]);
  const saved = join(tmp, 'saved.json');
  await dl.saveAs(saved);
  const text = readFileSync(saved, 'utf8');
  assert.ok(!text.includes('Alice') && !text.includes('👋') && !text.includes(A.slice(0, 20)), 'nothing readable in the file');
  const { data, summary } = await openChats(readChatsFile(text), NEW_PW);
  assert.deepEqual(summary, { chats: 1, messages: 2 });
  assert.deepEqual(data.convs[0].msgs.map((m) => m.body), ['Hi Alice, moving to my new phone', 'See you there 👋']);

  // Messages has the same two ways in its menu
  await page.evaluate(() => window.__campfire.go('messages'));
  await waitScreen(page, 'messages');
  await page.click(tid('chats-menu'));
  await page.waitForSelector(tid('chats-menu-save'));
  await both(page, '07-messages-menu');
});
