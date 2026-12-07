// The engine never stops the page while it writes its log (wasm patch 0119).
//
// What happened (Beam PWA 0.2.32, 2026-12-06/07): wallets with an @name froze on Home right after unlock,
// for good: taps did nothing, the node stayed "Connecting…", a black screen after the app went to the
// background. The engine's logger held its lock while a wallet-thread log line was handed to the page's
// main thread *synchronously*; when the main thread logged at that moment (an app opening writes "AppsApi
// created") it waited for the lock, the wallet thread waited for the main thread, and neither ever moved
// again. 0.2.32's new-message reader opened apps on Home just after unlock, when the engine logs most.
//
// This test makes the same meeting likely: the wallet thread writes log lines without pause (a malformed
// request is answered with a warning each), and meanwhile apps are opened and closed the app's own way,
// one at a time. The page must keep answering and a tap must work. With the logger of
// 7.5.14548 + patches 0101-0118 it froze within seconds; with 0119 it must not.
//   node --test test/e2e/engine_log_lock.test.mjs        (ENGINES=chromium,webkit)
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { webkit } from 'playwright-core';
import { startServer, launch, recordedPage, waitScreen, sleep, PWA } from './harness.mjs';
import { createWallet, waitHome } from './flows.mjs';

const PORT = 8843;
const ENGINES = (process.env.ENGINES || 'chromium,webkit').split(',');
const ROUNDS = Number(process.env.LOG_LOCK_ROUNDS || 3);
let tmp, srv;

test.before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'campfire-loglock-'));
  execFileSync(process.execPath, [join(PWA, 'tools', 'build.mjs'), '--out', join(tmp, 'dist'), '--quiet'], { cwd: PWA });
  srv = await startServer({ root: join(tmp, 'dist'), port: PORT });
});
test.after(() => {
  if (srv) srv.stop();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

/** page.evaluate, or 'STOPPED' when the page has not answered within ms. */
const ask = (page, fn, arg, ms = 6000) => Promise.race([page.evaluate(fn, arg), sleep(ms).then(() => 'STOPPED')]);

for (const engine of ENGINES) {
  test(`${engine}: apps open while the engine writes its log, and the page keeps answering`, { timeout: 25 * 60000 }, async () => {
    const browser = engine === 'webkit' ? await webkit.launch() : await launch();
    try {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: 'en-GB' });
      const { page } = await recordedPage(ctx, { label: `loglock-${engine}` });
      await page.goto(srv.url);
      await createWallet(page, { password: `ll-${Math.random().toString(36).slice(2, 10)}` });
      await waitHome(page, { timeout: 12 * 60000 });
      for (let round = 1; round <= ROUNDS; round++) {
        // the wallet thread writes 3000 warnings in a row; meanwhile six apps open and close, one at a time
        const started = await ask(page, async () => {
          const { wallet } = await import('./lib/wallet.js');
          const { openApp } = await import('./lib/contracts.js');
          // a steady stream: a few malformed requests every few milliseconds, each written to the log by the
          // wallet thread, for as long as the apps are opening
          const flood = setInterval(() => {
            for (let i = 0; i < 4; i++) wallet.session.client.sendRequest('{');
          }, 2);
          window.__opens = (async () => {
            const done = [];
            for (let i = 0; i < 6; i++) {
              const app = await openApp({ appName: `Log test ${i}`, appUrl: `campfire-test:loglock/${i}` });
              done.push(app.name);
              app.close();
            }
            return done.length;
          })()
            .catch((e) => `failed: ${e && e.message}`)
            .finally(() => clearInterval(flood));
          return true;
        });
        assert.equal(started, true, `round ${round}: the page stopped answering as the apps began to open`);
        const opened = await ask(page, () => window.__opens, null, 90000);
        assert.notEqual(opened, 'STOPPED', `round ${round}: the page stopped answering while the engine wrote its log`);
        assert.equal(opened, 6, `round ${round}: the six apps opened`);
        for (let i = 0; i < 5; i++) {
          assert.notEqual(await ask(page, () => 1), 'STOPPED', `round ${round}: the page stopped answering afterwards`);
          await sleep(500);
        }
      }
      // and a tap still works
      await page.click('[data-testid="messages"]', { timeout: 10000 });
      await waitScreen(page, 'messages', 15000);
      await ctx.close();
    } finally {
      await browser.close().catch(() => {});
    }
  });
}
