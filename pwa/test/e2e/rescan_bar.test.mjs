// Rescan from BEAM's real snapshot in Safari's engine (WebKit): the bar shows what the % line says.
//
// Replayed 2026-12-07 (owner's report): BEAM's engine reports every record it reads, ~40,000 times a second.
// Each report restarted the bar's CSS slide; in WebKit the bar then stayed at 0 while the % ran to 92%, and the
// page made ~3,000,000 DOM changes in one rescan. Now one update per 200 ms (lib/wallet.js PROGRESS_MS) and a
// 0.2 s linear slide (project rules R17).
//
// Needs the snapshot at ~/.cache/campfire-beam/mainnet_recovery.bin (curl -o it from
// https://mobile-restore.beam.mw/mainnet/mainnet_recovery.bin, ~320 MB); skipped without it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { webkit } from 'playwright-core';
import { startServer, recordedPage, waitScreen, PWA } from './harness.mjs';
import { createWallet, waitHome } from './flows.mjs';

const tid = (id) => `[data-testid="${id}"]`;
const SNAP = join(homedir(), '.cache', 'campfire-beam', 'mainnet_recovery.bin');
const skip = existsSync(SNAP) ? false : `no snapshot at ${SNAP}`;
const PORT = Number(process.env.CAMPFIRE_RESCAN_BAR_PORT || 8853);
let tmp, srv, browser;

test.before(async () => {
  if (skip) return;
  tmp = mkdtempSync(join(tmpdir(), 'campfire-rescanbar-'));
  execFileSync(process.execPath, [join(PWA, 'tools', 'build.mjs'), '--out', join(tmp, 'dist'), '--quiet'], { cwd: PWA });
  srv = await startServer({ root: join(tmp, 'dist'), port: PORT });
  browser = await webkit.launch();
});
test.after(async () => {
  await browser?.close();
  srv?.stop();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

test('Rescan from the snapshot file: the bar keeps up with the % (WebKit), and the page is not flooded', { skip, timeout: 20 * 60000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const { page } = await recordedPage(ctx, { label: 'rescan-bar' });
  await page.goto(srv.url);
  await createWallet(page, { password: `rb-${Math.random().toString(36).slice(2, 10)}` });
  await waitHome(page);
  await page.evaluate(() => window.__campfire.go('settings'));
  await waitScreen(page, 'settings');
  await page.click(tid('rescan-row'));
  await waitScreen(page, 'fastStart');
  await page.evaluate(() => {
    window.__rb = { s: [], muts: 0 };
    new MutationObserver((m) => {
      window.__rb.muts += m.length;
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['style'], characterData: true, childList: true });
    setInterval(() => {
      const p = document.querySelector('main .progress');
      const line = [...document.querySelectorAll('main p.small')].map((e) => e.textContent).find((x) => /\d+%/.test(x));
      if (!p || !p.firstChild || !line) return;
      // what is drawn (mid-slide included) against what the line says
      window.__rb.s.push([p.firstChild.getBoundingClientRect().width / p.getBoundingClientRect().width, Number(line.match(/(\d+)%/)[1]) / 100]);
    }, 100);
  });
  await page.setInputFiles(tid('recovery-file'), SNAP);
  await page.waitForFunction(() => document.getElementById('app').dataset.screen === 'home' || document.querySelector('main .notice.error'), null, { timeout: 15 * 60000, polling: 2000 });
  assert.equal(await page.evaluate(() => document.getElementById('app').dataset.screen), 'home', 'the rescan finished');
  const { s, muts } = await page.evaluate(() => window.__rb);
  assert.ok(s.length > 50, `the bar was seen while reading (${s.length} samples)`);
  const worst = Math.max(...s.map(([bar, pct]) => Math.abs(bar - pct)));
  console.log(`# ${s.length} samples, worst bar vs % gap ${(worst * 100).toFixed(1)} points, ${muts} DOM changes`);
  assert.ok(worst <= 0.05, `the bar is never more than 5 points from the % (worst ${(worst * 100).toFixed(1)})`);
  assert.ok(muts < 20000, `one screen update per 200 ms, not one per record (${muts} DOM changes)`);
});
