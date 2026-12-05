// Visual pass of Messages with no money: a new empty wallet, Home (5 tiles) and the get-a-name screen,
// phone 375 + desktop 1280, light + dark. Spends nothing.   node test/e2e/visual_chat.mjs
import { startServer, launch, recordedPage, shot, waitScreen, sleep } from './harness.mjs';
import { waitHome, createWallet } from './flows.mjs';
import { tid, log } from './live_common.mjs';

const srv = await startServer({ port: Number(process.env.VIS_PORT || 8872) });
const browser = await launch();
const ctx = await browser.newContext({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 2, locale: 'en-GB' });
const { page } = await recordedPage(ctx, { label: 'vis' });
let exit = 0;
try {
  await page.goto(srv.url);
  await createWallet(page, { password: `vis-${Math.random().toString(36).slice(2, 10)}` });
  await waitHome(page, { timeout: 10 * 60000 });
  await page.waitForFunction(() => window.__campfire.inSync() === true, null, { timeout: 15 * 60000 }).catch(() => log('not in sync yet; shooting anyway'));
  await sleep(3000);
  for (const [w, h] of [[375, 812], [1280, 800]]) {
    await page.setViewportSize({ width: w, height: h });
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.evaluate(() => window.__campfire.go('home'));
      await waitScreen(page, 'home');
      await sleep(1200);
      await shot(page, `vis-chat-${w}-${scheme}-home`);
      await page.evaluate(() => window.__campfire.go('messages'));
      await waitScreen(page, 'messages');
      await page.waitForSelector(tid('chat-name'), { timeout: 120000 });
      await sleep(800);
      await shot(page, `vis-chat-${w}-${scheme}-get-name`);
      await page.fill(tid('chat-name'), 'alice');
      await sleep(6000);
      await shot(page, `vis-chat-${w}-${scheme}-taken-or-free`);
      await page.fill(tid('chat-name'), `pwavis${Math.floor(Math.random() * 1e6)}`);
      await sleep(8000);
      await shot(page, `vis-chat-${w}-${scheme}-free-no-beam`);
      const details = await page.$('details.small summary');
      if (details) { await details.click(); await sleep(500); await shot(page, `vis-chat-${w}-${scheme}-details`); }
      await page.fill(tid('chat-name'), '1x');
      await sleep(1500);
      await shot(page, `vis-chat-${w}-${scheme}-bad-name`);
    }
  }
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  log('horizontal overflow at the end:', overflow);
  log('VISUAL PASS DONE');
} catch (e) {
  exit = 1;
  log('VISUAL FAILED:', e.message);
  await shot(page, 'vis-chat-FAIL').catch(() => {});
} finally {
  await browser.close();
  srv.stop();
}
process.exit(exit);
