// LIVE MONEY TEST on BEAM mainnet: Messages, from the screens, two real wallets.
//
//   npm run e2e:live:chat      (spends real BEAM: two names, about 20.2 BEAM, locked as BEAM/NPH liquidity)
//
// Wallet A is the test wallet FUNDER2, restored through the real Restore screen. Wallet B is a new wallet
// made for the run (its words are kept with keepThrowaway, never printed). Each is topped up to cover one
// name by the native test wallet (LIVE_CHAT_TOPUP: a script that runs `beam-wallet send` with its password
// in a 0600 file, never on argv), only as far as it is short.
//   1. A and B each get an @name on Messages. Every approve sheet is read before it is approved: the title,
//      one BEAM amount equal to the price the screen drew, nothing received, the network fee exactly
//      0.051 BEAM. BEAM must then move by exactly that.
//   2. A writes to B by name; B sees it from @A (checked by its signature) and answers; A sees the answer
//      and its own message marked delivered.
// Messages are never printed in the log beyond their test text. Run with CAMPFIRE_IGNORE_NODE_CERTS=1 when
// BEAM's node certificates have lapsed.
import { execFileSync } from 'node:child_process';
import { startServer, launch, recordedPage, shot, waitScreen, sleep } from './harness.mjs';
import { waitHome, waitSynced, createWallet, unlockWithPassword } from './flows.mjs';
import { tid, log, funderWords, restoreFunder, total, waitTx, keepThrowaway } from './live_common.mjs';

const PORT = Number(process.env.LIVE_PORT || 8871);
const NAME_FEE = 5100000n; // 0.051 BEAM: three calls (lib/chat.js REGISTER_NETWORK_FEE)
const NAME_MAX_PAY = 1020000000n; // refuse any name dearer than 10.2 BEAM
const NEED = 1030000000n; // one name and its fee, with room: 10.3 BEAM
const pwA = `live-chat-a-${Math.random().toString(36).slice(2, 10)}`;
const pwB = `live-chat-b-${Math.random().toString(36).slice(2, 10)}`;
const suffix = String(Math.floor(1000 + Math.random() * 9000));
const NAME_A = `pwatest_a${suffix}`;
const NAME_B = `pwatest_b${suffix}`;

const groth = (text) => {
  const m = /([0-9][0-9,]*)(?:\.([0-9]{1,8}))?\s*BEAM/.exec(String(text || ''));
  if (!m) throw new Error(`not a BEAM amount: ${text}`);
  return BigInt(m[1].replace(/,/g, '')) * 100000000n + BigInt((m[2] || '').padEnd(8, '0'));
};

const srv = await startServer({ port: PORT });
const browser = await launch();
const ctxA = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'en-GB' });
const ctxB = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'en-GB' });
const { page: A } = await recordedPage(ctxA, { label: 'A' });
const { page: B } = await recordedPage(ctxB, { label: 'B' });

async function readSheet(p) {
  await p.waitForSelector(tid('consent'), { timeout: 180000 });
  const text = async (id) => ((await p.$(tid(id))) ? (await p.textContent(tid(id))).trim() : null);
  return { title: (await p.textContent('.consent h2')).trim(), app: await text('consent-app'), pay: await text('consent-pay-0'), pay2: await text('consent-pay-1'), get: await text('consent-get-0'), fee: await text('consent-fee'), notEnough: await text('consent-not-enough'), button: await text('consent-approve') };
}

async function approveIf(p, password, label, problem) {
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
  await p.fill(tid('auth-pw'), password);
  await p.click(tid('auth-submit'));
  return sheet;
}

async function awake(p, password) {
  const screen = await p.evaluate(() => document.getElementById('app') && document.getElementById('app').dataset.screen);
  if (screen === 'unlock') {
    await unlockWithPassword(p, password);
    await waitHome(p, { timeout: 120000 });
  }
}

const txIds = async (p) => new Set((await p.evaluate(() => window.__campfire.txs())).map((t) => t.txId));

/** Gets `name` for the wallet on page p, through the Messages screen. Returns what the sheet charged. */
async function getName(p, password, name, label) {
  await awake(p, password);
  await p.evaluate(() => window.__campfire.go('messages'));
  await waitScreen(p, 'messages');
  await p.waitForSelector(tid('chat-name'), { timeout: 120000 });
  await shot(p, `live-chat-${label}-01-get-name`);
  await p.fill(tid('chat-name'), name);
  await p.waitForFunction(() => /is free/.test(document.querySelector('[data-testid="chat-name-status"]').textContent), null, { timeout: 180000 });
  await p.waitForFunction(() => !document.querySelector('[data-testid="chat-register"]').disabled, null, { timeout: 120000 });
  const drawn = groth(await p.textContent(tid('chat-total'))); // rounded to 0.01 BEAM
  await p.click('details.small summary');
  const exact = [...(await p.textContent('details.small p')).matchAll(/[0-9][0-9,]*(?:\.[0-9]{1,8})?\s*BEAM/g)].map((m) => groth(m[0]));
  if (exact.length !== 2) throw new Error(`${label}: "Where it goes" should name 2 amounts`);
  const [price, fee] = exact;
  if (fee !== NAME_FEE) throw new Error(`${label}: the screen says the fee is ${fee}`);
  const diff = price + fee - drawn;
  if (diff > 500000n || diff < -500000n) throw new Error(`${label}: −${drawn} drawn, but ${price} + ${fee} explained`);
  log(`${label}: ${name} is free; the screen draws −${drawn} groth, exactly ${price} + ${fee}`);
  await shot(p, `live-chat-${label}-02-free`);
  const before = BigInt((await total(p, 0)).available);
  const seen = await txIds(p);
  await p.click(tid('chat-register'));
  const sheet = await approveIf(p, password, `${label}-name`, (s) => {
    if (!/Confirm your name/.test(s.title)) return `title ${s.title}`;
    if (s.pay2 || s.get) return 'more than one amount';
    const pay = groth(s.pay);
    if (pay > NAME_MAX_PAY) return `it pays ${s.pay}`;
    if (groth(s.fee) !== NAME_FEE) return `fee ${s.fee}`;
    if (pay !== price) return `pays ${s.pay}, the screen said ${price}`;
    return null;
  });
  const tx = await waitTx(p, (t) => !seen.has(t.txId), `${label} name`, 25 * 60000);
  log(`${label}: name confirmed, kernel ${tx.kernel}`);
  await p.waitForSelector(tid('chat-registered'), { timeout: 120000 }).catch(() => {});
  await shot(p, `live-chat-${label}-03-registered`);
  await sleep(10000);
  const after = BigInt((await total(p, 0)).available);
  const moved = before - after;
  log(`${label}: BEAM moved ${moved} groth, sheet said ${groth(sheet.pay) + NAME_FEE}`);
  if (moved !== groth(sheet.pay) + NAME_FEE) throw new Error(`${label}: BEAM moved ${moved}, not what the sheet said`);
}

async function openChatByName(p, name) {
  await p.evaluate(() => window.__campfire.go('messages'));
  await waitScreen(p, 'messages');
  await p.waitForSelector(tid('chat-new'), { state: 'visible', timeout: 120000 });
  await p.click(tid('chat-new'));
  await p.fill(tid('chat-new-name'), name);
  await p.waitForSelector(tid('chat-new-go'), { timeout: 120000 });
  await p.click(tid('chat-new-go'));
  await waitScreen(p, 'chatThread');
}

async function sendText(p, text) {
  await p.fill(tid('chat-compose'), text);
  await p.click(tid('chat-send'));
  await p.waitForFunction((tx) => [...document.querySelectorAll('[data-testid="chat-msg"][data-dir="out"]')].some((m) => m.textContent.includes(tx) && ['sent', 'delivered'].includes(m.dataset.state)), text, { timeout: 120000 });
}

let exit = 0;
try {
  log(`A: FUNDER2 restored; B: a new wallet. Names ${NAME_A} and ${NAME_B}.`);
  await A.goto(srv.url);
  await B.goto(srv.url);
  let wordsB = null;
  await Promise.all([
    (async () => {
      await restoreFunder(A, funderWords(), pwA, 'live-chat-a');
      await waitHome(A, { timeout: 20 * 60000 });
      await waitSynced(A, 15 * 60000);
      await A.waitForFunction(() => window.__campfire.sync().canSend, null, { timeout: 300000 });
    })(),
    (async () => {
      ({ words: wordsB } = await createWallet(B, { password: pwB }));
      keepThrowaway('CHATB', wordsB);
      await waitHome(B, { timeout: 10 * 60000 });
      await waitSynced(B, 15 * 60000);
    })(),
  ]);
  await sleep(8000);
  // ---------------------------------------------------------------- 0. top-ups from the native test wallet
  for (const [p, n] of [[A, 'A'], [B, 'B']]) {
    const have = BigInt((await total(p, 0)).available);
    log(`${n}: ${have} groth available`);
    if (have >= NEED) continue;
    const script = process.env.LIVE_CHAT_TOPUP;
    if (!script) throw new Error(`${n} has ${have} groth, needs ${NEED}; set LIVE_CHAT_TOPUP`);
    const addr = await p.evaluate(() => window.__campfire.createAddress('regular'));
    if (!addr.ok) throw new Error(`${n} could not make an address`);
    const amount = ((NEED - have + 10000000n) / 1000000n) * 1000000n; // to the 0.01 BEAM, 0.1 BEAM over
    const beam = `${amount / 100000000n}.${String(amount % 100000000n).padStart(8, '0')}`;
    log(`${n}: topping up ${beam} BEAM from the native test wallet`);
    const out = execFileSync('python3', ['-I', script, 'lwtest', 'send', `--receiver_addr=${addr.r}`, `--amount=${beam}`, '--fee=100000'], { encoding: 'utf8', timeout: 20 * 60000 });
    if (!/exit 0/.test(out)) throw new Error(`${n}: the top-up did not go: ${out.split('\n').slice(-5).join(' | ')}`);
    await p.waitForFunction((need) => BigInt(window.__campfire.totals()[0] ? window.__campfire.totals()[0].available : '0') >= BigInt(need), String(NEED), { timeout: 20 * 60000, polling: 3000 });
    log(`${n}: topped up`);
  }

  // ---------------------------------------------------------------- 1. names
  await getName(A, pwA, NAME_A, 'A');
  await getName(B, pwB, NAME_B, 'B');

  // ---------------------------------------------------------------- 2. A writes, B answers
  await awake(A, pwA);
  await openChatByName(A, NAME_B);
  await shot(A, 'live-chat-A-04-thread-empty');
  await sendText(A, 'Hello from A, over SBBS');
  log('A: sent');
  await shot(A, 'live-chat-A-05-sent');

  await awake(B, pwB);
  await B.evaluate(() => window.__campfire.go('messages'));
  await waitScreen(B, 'messages');
  await B.waitForSelector(`[data-testid="chat-row"][data-name="${NAME_A}"]`, { timeout: 10 * 60000 });
  log('B: a chat from', NAME_A);
  await shot(B, 'live-chat-B-04-list');
  await B.click(`[data-testid="chat-row"][data-name="${NAME_A}"]`);
  await waitScreen(B, 'chatThread');
  await B.waitForFunction(() => [...document.querySelectorAll('[data-testid="chat-msg"][data-dir="in"]')].some((m) => m.textContent.includes('Hello from A')), null, { timeout: 60000 });
  await sendText(B, 'Hi A, B here. Привет 👋');
  log('B: answered');
  await shot(B, 'live-chat-B-05-thread');

  await A.waitForFunction(() => [...document.querySelectorAll('[data-testid="chat-msg"][data-dir="in"]')].some((m) => m.textContent.includes('B here')), null, { timeout: 10 * 60000 });
  await A.waitForFunction(() => [...document.querySelectorAll('[data-testid="chat-msg"][data-dir="out"]')].some((m) => m.dataset.state === 'delivered'), null, { timeout: 10 * 60000 });
  log('A: got the answer; its message is marked delivered');
  await shot(A, 'live-chat-A-06-thread');
  for (const [p, n] of [[A, 'A'], [B, 'B']]) {
    await p.emulateMedia({ colorScheme: 'dark' });
    await sleep(500);
    await shot(p, `live-chat-${n}-07-thread-dark`);
    await p.evaluate(() => window.__campfire.go('messages'));
    await waitScreen(p, 'messages');
    await sleep(3000);
    await shot(p, `live-chat-${n}-08-list-dark`);
    await p.emulateMedia({ colorScheme: 'light' });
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
