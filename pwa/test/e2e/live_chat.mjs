// LIVE MONEY TEST on BEAM mainnet: Messages, from the screens, two real wallets.
//
//   npm run e2e:live:chat      (a name costs about 10.06 BEAM, locked as BEAM/NPH liquidity; only spent
//                               for a wallet that has no name yet)
//
// Wallet A is FUNDER2 and wallet B is CHATB (a test wallet made by an earlier run; a new one, kept with
// keepThrowaway, when there is none), both restored through the real Restore screen. The run picks up from
// whatever state the chain is in, so it can be run again:
//   - no name yet: the wallet tops up from the native test wallet if short (LIVE_CHAT_TOPUP), gets the name
//     on the Messages screen, and the approve sheet must pay exactly the price the screen explained, with a
//     0.051 BEAM fee and nothing received;
//   - a name whose messages go to another device (always so after a restore): "Get them here", and that
//     sheet must pay nothing, with a fee of exactly 0.0205 BEAM;
//   then A writes to B by name, B answers, and A sees the answer and its own message delivered.
// Screens are photographed along the way, phone size, dark and light. A wallet locks itself when idle:
// every wait unlocks it again. Run with CAMPFIRE_IGNORE_NODE_CERTS=1 when BEAM's node certificates lapsed.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { startServer, launch, recordedPage, shot, waitScreen, sleep } from './harness.mjs';
import { waitHome, waitSynced, createWallet, unlockWithPassword } from './flows.mjs';
import { tid, log, funderWords, restoreFunder, total, keepThrowaway, readEnv } from './live_common.mjs';

const PORT = Number(process.env.LIVE_PORT || 8871);
const NAME_FEE = 5100000n; // 0.051 BEAM: three calls (lib/chat.js REGISTER_NETWORK_FEE)
const MOVE_FEE = 2050000n; // 0.0205 BEAM: one call (lib/chat.js UPDATE_NETWORK_FEE)
const NAME_MAX_PAY = 1020000000n; // refuse any name dearer than 10.2 BEAM
const NEED = 1030000000n;
const suffix = String(Math.floor(1000 + Math.random() * 9000));
const pw = (n) => `live-chat-${n}-${Math.random().toString(36).slice(2, 10)}`;
const pwA = pw('a');
const pwB = pw('b');

const groth = (text) => {
  const m = /([0-9][0-9,]*)(?:\.([0-9]{1,8}))?\s*BEAM/.exec(String(text || ''));
  if (!m) throw new Error(`not a BEAM amount: ${text}`);
  return BigInt(m[1].replace(/,/g, '')) * 100000000n + BigInt((m[2] || '').padEnd(8, '0'));
};

const env = readEnv(join(homedir(), '.config', 'campfire-beam', 'test_wallets.env'));
const wordsB = (env.CHATB_WALLET_SEED || '').split(/\s+/).filter(Boolean);

const srv = await startServer({ port: PORT });
const browser = await launch();
const ctx = () => browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'en-GB' });
const { page: A } = await recordedPage(await ctx(), { label: 'A' });
const { page: B } = await recordedPage(await ctx(), { label: 'B' });
const PW = new Map([[A, pwA], [B, pwB]]);

async function awake(p) {
  const screen = await p.evaluate(() => document.getElementById('app') && document.getElementById('app').dataset.screen).catch(() => null);
  if (screen === 'unlock') {
    log('unlocking again after the idle lock');
    await unlockWithPassword(p, PW.get(p));
    await waitHome(p, { timeout: 180000 });
  }
}

/** Waits for a payment to complete, unlocking the wallet whenever it locked itself meanwhile. */
async function waitTx(p, pred, label, timeoutMs = 25 * 60000) {
  const t0 = Date.now();
  let seen = '';
  while (Date.now() - t0 < timeoutMs) {
    await awake(p);
    const tx = (await p.evaluate(() => window.__campfire.txs())).find(pred);
    const now = tx ? `status ${tx.status}` : 'not listed yet';
    if (now !== seen) log(`${label}: ${now} (${Math.round((Date.now() - t0) / 1000)} s)`);
    seen = now;
    if (tx && Number(tx.status) === 3) return tx;
    if (tx && [2, 4].includes(Number(tx.status))) throw new Error(`${label}: status ${tx.status}`);
    await sleep(5000);
  }
  throw new Error(`${label}: not completed in time`);
}

async function readSheet(p) {
  await p.waitForSelector(tid('consent'), { timeout: 180000 });
  const text = async (id) => ((await p.$(tid(id))) ? (await p.textContent(tid(id))).trim() : null);
  return { title: (await p.textContent('.consent h2')).trim(), app: await text('consent-app'), pay: await text('consent-pay-0'), pay2: await text('consent-pay-1'), get: await text('consent-get-0'), fee: await text('consent-fee'), notEnough: await text('consent-not-enough'), button: await text('consent-approve') };
}

async function approveIf(p, label, problem) {
  const sheet = await readSheet(p);
  log(`${label} sheet:`, JSON.stringify(sheet));
  await shot(p, `live-chat-${label}-sheet`);
  const why = !/Beam PWA/.test(sheet.app || '') ? 'the sheet does not name this wallet' : sheet.notEnough ? `the wallet says: ${sheet.notEnough}` : !sheet.button ? 'no approve button' : problem(sheet);
  if (why) {
    await p.click(tid('consent-cancel')).catch(() => {});
    throw new Error(`refusing the ${label} sheet: ${why}`);
  }
  await p.click(tid('consent-approve'));
  await p.waitForSelector(tid('auth-pw'), { timeout: 20000 });
  await p.fill(tid('auth-pw'), PW.get(p));
  await p.click(tid('auth-submit'));
  return sheet;
}

const txIds = async (p) => new Set((await p.evaluate(() => window.__campfire.txs())).map((t) => t.txId));

async function openMessages(p) {
  await awake(p);
  await p.evaluate(() => window.__campfire.go('messages'));
  await waitScreen(p, 'messages');
  // Either the get-a-name screen or the list.
  await p.waitForSelector(`${tid('chat-name')}, ${tid('chat-me')}`, { timeout: 180000 });
  await sleep(1500);
}

async function topUp(p, n) {
  const have = BigInt((await total(p, 0)).available);
  log(`${n}: ${have} groth available`);
  if (have >= NEED) return;
  const script = process.env.LIVE_CHAT_TOPUP;
  if (!script) throw new Error(`${n} has ${have} groth, needs ${NEED}; set LIVE_CHAT_TOPUP`);
  const addr = await p.evaluate(() => window.__campfire.createAddress('regular'));
  if (!addr.ok) throw new Error(`${n} could not make an address`);
  const amount = ((NEED - have + 10000000n) / 1000000n) * 1000000n;
  const beam = `${amount / 100000000n}.${String(amount % 100000000n).padStart(8, '0')}`;
  log(`${n}: topping up ${beam} BEAM from the native test wallet`);
  const out = execFileSync('python3', ['-I', script, 'lwtest', 'send', `--receiver_addr=${addr.r}`, `--amount=${beam}`, '--fee=100000'], { encoding: 'utf8', timeout: 20 * 60000 });
  if (!/exit 0/.test(out)) throw new Error(`${n}: the top-up did not go`);
  await p.waitForFunction((need) => BigInt(window.__campfire.totals()[0] ? window.__campfire.totals()[0].available : '0') >= BigInt(need), String(NEED), { timeout: 20 * 60000, polling: 3000 });
}

async function getName(p, n, name) {
  await topUp(p, n);
  await openMessages(p);
  await p.fill(tid('chat-name'), name);
  await p.waitForFunction(() => /is free/.test(document.querySelector('[data-testid="chat-name-status"]').textContent), null, { timeout: 180000 });
  await p.waitForFunction(() => !document.querySelector('[data-testid="chat-register"]').disabled, null, { timeout: 120000 });
  const drawn = groth(await p.textContent(tid('chat-total')));
  await p.click('details.small summary');
  const exact = [...(await p.textContent('details.small p')).matchAll(/[0-9][0-9,]*(?:\.[0-9]{1,8})?\s*BEAM/g)].map((m) => groth(m[0]));
  if (exact.length !== 2) throw new Error(`${n}: "Where it goes" should name 2 amounts`);
  const [price, fee] = exact;
  if (fee !== NAME_FEE) throw new Error(`${n}: the screen says the fee is ${fee}`);
  if (price + fee - drawn > 500000n || drawn - price - fee > 500000n) throw new Error(`${n}: −${drawn} drawn, but ${price} + ${fee} explained`);
  log(`${n}: ${name} is free; −${drawn} drawn, exactly ${price} + ${fee}`);
  await shot(p, `live-chat-${n}-01-free`);
  const before = BigInt((await total(p, 0)).available);
  const seen = await txIds(p);
  await p.click(tid('chat-register'));
  const sheet = await approveIf(p, `${n}-name`, (s) => {
    if (!/Confirm your name/.test(s.title)) return `title ${s.title}`;
    if (s.pay2 || s.get) return 'more than one amount';
    const pay = groth(s.pay);
    if (pay > NAME_MAX_PAY) return `it pays ${s.pay}`;
    if (pay !== price) return `pays ${s.pay}, the screen said ${price}`;
    if (groth(s.fee) !== NAME_FEE) return `fee ${s.fee}`;
    return null;
  });
  const tx = await waitTx(p, (t) => !seen.has(t.txId), `${n} name`);
  log(`${n}: name confirmed, kernel ${tx.kernel}`);
  await sleep(10000);
  await awake(p);
  const moved = before - BigInt((await total(p, 0)).available);
  if (moved !== groth(sheet.pay) + NAME_FEE) throw new Error(`${n}: BEAM moved ${moved}, the sheet said ${groth(sheet.pay) + NAME_FEE}`);
  log(`${n}: BEAM moved exactly what the sheet said`);
}

async function moveHere(p, n) {
  log(`${n}: messages go to another device; getting them here`);
  await shot(p, `live-chat-${n}-02-elsewhere`);
  const before = BigInt((await total(p, 0)).available);
  const seen = await txIds(p);
  await p.click(tid('chat-move-here'));
  await approveIf(p, `${n}-move`, (s) => (s.pay || s.pay2 || s.get ? `it moves ${s.pay || ''} ${s.get || ''}` : groth(s.fee) !== MOVE_FEE ? `fee ${s.fee}` : null));
  const tx = await waitTx(p, (t) => !seen.has(t.txId), `${n} move`);
  log(`${n}: moved, kernel ${tx.kernel}`);
  await sleep(10000);
  await awake(p);
  const moved = before - BigInt((await total(p, 0)).available);
  if (moved !== MOVE_FEE) throw new Error(`${n}: BEAM moved ${moved}, the sheet said ${MOVE_FEE}`);
  log(`${n}: BEAM moved exactly the fee`);
}

/** The wallet's name, getting one or moving its messages here as needed. */
async function ready(p, n, wantName) {
  await openMessages(p);
  if (await p.$(tid('chat-name'))) {
    await shot(p, `live-chat-${n}-00-get-name`);
    await getName(p, n, wantName);
    await openMessages(p);
  }
  if (await p.$(tid('chat-move-here'))) {
    await moveHere(p, n);
    await openMessages(p);
  }
  const me = (await p.textContent(`${tid('chat-me')} .t`)).trim().replace(/^@/, '');
  log(`${n}: is @${me}`);
  return me;
}

async function openChatByName(p, name) {
  await openMessages(p);
  await p.waitForSelector(tid('chat-new'), { state: 'visible', timeout: 120000 });
  await p.click(tid('chat-new'));
  await p.fill(tid('chat-new-name'), name);
  await p.waitForSelector(tid('chat-new-go'), { timeout: 120000 });
  await p.click(tid('chat-new-go'));
  await waitScreen(p, 'chatThread');
  await sleep(1500);
}

async function sendText(p, text) {
  await awake(p);
  await p.fill(tid('chat-compose'), text);
  await p.click(tid('chat-send'));
  await p.waitForFunction((tx) => [...document.querySelectorAll('[data-testid="chat-msg"][data-dir="out"]')].some((m) => m.textContent.includes(tx) && ['sent', 'delivered'].includes(m.dataset.state)), text, { timeout: 120000 });
}

async function waitIn(p, text, timeout = 10 * 60000) {
  const t0 = Date.now();
  for (;;) {
    await awake(p);
    if (await p.evaluate((tx) => [...document.querySelectorAll('[data-testid="chat-msg"][data-dir="in"]')].some((m) => m.textContent.includes(tx)), text).catch(() => false)) return;
    if (Date.now() - t0 > timeout) throw new Error(`"${text}" did not arrive`);
    await sleep(3000);
  }
}

async function theme(p, which) {
  await awake(p);
  await p.evaluate(() => window.__campfire.go('settings'));
  await waitScreen(p, 'settings');
  await p.selectOption(tid('theme-select'), which);
  await sleep(300);
}

let exit = 0;
try {
  log(`A: FUNDER2, B: ${wordsB.length === 12 ? 'CHATB' : 'a new wallet'}; restoring both`);
  await A.goto(srv.url);
  await B.goto(srv.url);
  await Promise.all([
    (async () => {
      await restoreFunder(A, funderWords(), pwA, 'live-chat-a');
      await waitHome(A, { timeout: 20 * 60000 });
      await waitSynced(A, 15 * 60000);
      await A.waitForFunction(() => window.__campfire.sync().canSend, null, { timeout: 300000 });
    })(),
    (async () => {
      if (wordsB.length === 12) await restoreFunder(B, wordsB, pwB, 'live-chat-b');
      else keepThrowaway('CHATB', (await createWallet(B, { password: pwB })).words);
      await waitHome(B, { timeout: 20 * 60000 });
      await waitSynced(B, 15 * 60000);
      await B.waitForFunction(() => window.__campfire.sync().canSend, null, { timeout: 300000 });
    })(),
  ]);
  await sleep(8000);

  const nameA = await ready(A, 'A', `pwatest_a${suffix}`);
  const nameB = await ready(B, 'B', `pwatest_b${suffix}`);
  await shot(A, 'live-chat-A-03-list-empty');

  // ---------------------------------------------------------------- A writes, B answers
  await openChatByName(A, nameB);
  await shot(A, 'live-chat-A-04-thread-hello');
  await sendText(A, 'Hi! This is A, writing over SBBS 🙂');
  await sendText(A, 'Can you read this?');
  log('A: sent two');
  await shot(A, 'live-chat-A-05-sent');

  await openMessages(B);
  await B.waitForSelector(`[data-testid="chat-row"][data-name="${nameA}"]`, { timeout: 10 * 60000 });
  log('B: a chat from', nameA);
  await shot(B, 'live-chat-B-04-list-unread');
  await B.click(`[data-testid="chat-row"][data-name="${nameA}"]`);
  await waitScreen(B, 'chatThread');
  await waitIn(B, 'Can you read this?', 60000);
  await sendText(B, 'Yes, loud and clear. Привет 👋');
  await sendText(B, 'A longer one, to see how a bubble wraps when someone writes a few lines at once, like people do.');
  await sendText(B, '👍');
  log('B: answered');
  await shot(B, 'live-chat-B-05-thread');

  await openMessages(A);
  await sleep(2000);
  await shot(A, 'live-chat-A-06-list-unread');
  await A.click(`[data-testid="chat-row"][data-name="${nameB}"]`);
  await waitScreen(A, 'chatThread');
  await waitIn(A, 'loud and clear');
  await A.waitForFunction(() => [...document.querySelectorAll('[data-testid="chat-msg"][data-dir="out"]')].some((m) => m.dataset.state === 'delivered'), null, { timeout: 10 * 60000 });
  log('A: has the answers; its messages are marked delivered');
  await sendText(A, 'Great, works both ways ✅');
  await sleep(2000);
  await shot(A, 'live-chat-A-07-thread');

  // ---------------------------------------------------------------- light theme, and the chat menu
  for (const [p, n, other] of [[A, 'A', nameB], [B, 'B', nameA]]) {
    await theme(p, 'light');
    await openMessages(p);
    await shot(p, `live-chat-${n}-08-list-light`);
    await p.click(`[data-testid="chat-row"][data-name="${other}"]`);
    await waitScreen(p, 'chatThread');
    await sleep(2500);
    await shot(p, `live-chat-${n}-09-thread-light`);
    await p.click(tid('chat-menu'));
    await sleep(600);
    await shot(p, `live-chat-${n}-10-menu-light`);
    await p.keyboard.press('Escape');
    await theme(p, 'dark');
  }
  log('LIVE CHAT TEST PASSED');
} catch (e) {
  exit = 1;
  log('LIVE CHAT TEST FAILED:', e.message);
  await shot(A, 'live-chat-FAIL-A').catch(() => {});
  await shot(B, 'live-chat-FAIL-B').catch(() => {});
} finally {
  await browser.close();
  srv.stop();
}
process.exit(exit);
