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
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { homedir } from 'node:os';
import { startServer, launch, recordedPage, shot, waitScreen, sleep } from './harness.mjs';
import { waitHome, waitSynced, createWallet, unlockWithPassword } from './flows.mjs';
import { tid, log, funderWords, restoreFunder, total, keepThrowaway, readEnv } from './live_common.mjs';

const PORT = Number(process.env.LIVE_PORT || 8871);
const PHOTO_DIR = mkdtempSync(join(tmpdir(), 'live-chat-'));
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
const browser = await launch({ fakeMic: true });
const ctx = () => browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'en-GB', permissions: ['microphone'] });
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
/** Synced and able to send, unlocking again whenever the idle lock closes the wallet while it catches up. */
async function readyToSend(p, label, timeoutMs = 30 * 60000) {
  const t0 = Date.now();
  for (;;) {
    await awake(p);
    if (await p.evaluate(() => Boolean(window.__campfire.running() && window.__campfire.sync().canSend)).catch(() => false)) {
      log(`${label}: ready, ${(await total(p, 0)).available} groth available`);
      return;
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`${label}: not able to send after ${Math.round(timeoutMs / 60000)} min`);
    await sleep(10000);
  }
}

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

async function topUp(p, n, need = NEED) {
  const have = BigInt((await total(p, 0)).available);
  log(`${n}: ${have} groth available`);
  if (have >= need) return;
  const script = process.env.LIVE_CHAT_TOPUP;
  if (!script) throw new Error(`${n} has ${have} groth, needs ${need}; set LIVE_CHAT_TOPUP`);
  const addr = await p.evaluate(() => window.__campfire.createAddress('regular'));
  if (!addr.ok) throw new Error(`${n} could not make an address`);
  const amount = ((need - have + 10000000n) / 1000000n) * 1000000n;
  const beam = `${amount / 100000000n}.${String(amount % 100000000n).padStart(8, '0')}`;
  log(`${n}: topping up ${beam} BEAM from the native test wallet`);
  const out = execFileSync('python3', ['-I', script, 'lwtest', 'send', `--receiver_addr=${addr.r}`, `--amount=${beam}`, '--fee=100000'], { encoding: 'utf8', timeout: 20 * 60000 });
  if (!/exit 0/.test(out)) throw new Error(`${n}: the top-up did not go`);
  await p.waitForFunction((want) => BigInt(window.__campfire.totals()[0] ? window.__campfire.totals()[0].available : '0') >= BigInt(want), String(need), { timeout: 20 * 60000, polling: 3000 });
}

/**
 * When `dst` is short of `need` and `src` has more than it needs, `src` pays the difference (+0.005) through its
 * own Send screen, review and password, as a person would: both are this run's test wallets.
 */
async function share(src, srcName, srcNeed, dst, dstName, need) {
  const have = BigInt((await total(dst, 0)).available);
  if (have >= need) return;
  const amount = ((need - have + 500000n) / 100000n) * 100000n;
  const spare = BigInt((await total(src, 0)).available) - srcNeed - 100000n;
  if (spare < amount) return;
  const beam = `${amount / 100000000n}.${String(amount % 100000000n).padStart(8, '0')}`;
  log(`${srcName} pays ${dstName} ${beam} BEAM for this run's fees`);
  const addr = await dst.evaluate(() => window.__campfire.createAddress('regular'));
  if (!addr.ok) throw new Error(`${dstName} could not make an address`);
  const seen = await txIds(src);
  await src.evaluate(() => window.__campfire.go('send'));
  await waitScreen(src, 'send');
  await src.fill(tid('send-address'), addr.r);
  await src.fill(tid('send-amount'), beam);
  await src.waitForFunction(() => !document.querySelector('[data-testid="review"]').disabled, null, { timeout: 60000 });
  await src.click(tid('review'));
  await waitScreen(src, 'review');
  await src.click(tid('confirm-send'));
  await src.waitForSelector(tid('auth-pw'), { timeout: 20000 });
  await src.fill(tid('auth-pw'), PW.get(src));
  await src.click(tid('auth-submit'));
  await waitTx(src, (t) => !seen.has(t.txId), `${srcName} pays ${dstName}`);
  await dst.waitForFunction((want) => BigInt(window.__campfire.totals()[0] ? window.__campfire.totals()[0].available : '0') >= BigInt(want), String(need), { timeout: 20 * 60000, polling: 3000 });
  log(`${dstName}: has it`);
}

async function getName(p, n, name) {
  await topUp(p, n);
  await openMessages(p);
  await p.fill(tid('chat-name'), name);
  await p.waitForFunction(() => /is available/.test(document.querySelector('[data-testid="chat-name-status"]').textContent), null, { timeout: 180000 });
  await p.waitForFunction(() => !document.querySelector('[data-testid="chat-register"]').disabled, null, { timeout: 120000 });
  const drawn = groth(await p.textContent(tid('chat-total')));
  await p.click('details.small summary');
  const exact = [...(await p.textContent('details.small p')).matchAll(/[0-9][0-9,]*(?:\.[0-9]{1,8})?\s*BEAM/g)].map((m) => groth(m[0]));
  if (exact.length !== 2) throw new Error(`${n}: "Where it goes" should name 2 amounts`);
  const [price, fee] = exact;
  if (fee !== NAME_FEE) throw new Error(`${n}: the screen says the fee is ${fee}`);
  if (price + fee - drawn > 500000n || drawn - price - fee > 500000n) throw new Error(`${n}: −${drawn} drawn, but ${price} + ${fee} explained`);
  log(`${n}: ${name} is available; −${drawn} drawn, exactly ${price} + ${fee}`);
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

// waitFor: the text as shown (formatting marks are drawn, not shown), when it differs from what is typed
async function sendText(p, text, waitFor = text) {
  await awake(p);
  await p.fill(tid('chat-compose'), text);
  await p.click(tid('chat-send'));
  await p.waitForFunction((tx) => [...document.querySelectorAll('[data-testid="chat-msg"][data-dir="out"]')].some((m) => m.textContent.includes(tx) && ['sent', 'delivered'].includes(m.dataset.state)), waitFor, { timeout: 120000 });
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
      await readyToSend(A, 'A');
    })(),
    (async () => {
      if (wordsB.length === 12) await restoreFunder(B, wordsB, pwB, 'live-chat-b');
      else keepThrowaway('CHATB', (await createWallet(B, { password: pwB })).words);
      await waitHome(B, { timeout: 20 * 60000 });
      await readyToSend(B, 'B');
    })(),
  ]);
  await sleep(8000);

  // Every step costs network fees only. Below what is needed, the run stops before spending anything.
  const groups = process.env.LIVE_GROUPS !== '0';
  // What is left to spend once both are ready (getting messages here is already paid): A a tip (0.0011) and, with
  // groups, a create, an invite and a delete (0.055); B with groups a join and a leave (0.0485).
  // Getting messages to this browser costs 0.0205 BEAM when they go elsewhere now; counted here as possible.
  const MOVE = 2050000n;
  const needA = (groups ? 5700000n : 200000n) + MOVE;
  const needB = (groups ? 5000000n : 0n) + MOVE;
  await share(B, 'B', needB, A, 'A', needA);
  await share(A, 'A', needA, B, 'B', needB);
  for (const [p, n, need] of [[A, 'A', needA], [B, 'B', needB]]) {
    const have = BigInt((await total(p, 0)).available);
    if (have < need && !process.env.LIVE_CHAT_TOPUP_OK) throw new Error(`${n} has ${have} groth, the run needs about ${need}: top it up first`);
  }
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

  // ---------------------------------------------------------------- replies, formatting, a photo, voice, a poll, a tip
  if (process.env.LIVE_RICH !== '0') {
    // A is in the chat with B (from above). Formatting, then a photo.
    await sendText(A, 'This is **bold**, _italic_ and `code`', 'This is bold, italic and code');
    const jpg = join(PHOTO_DIR, 'photo.jpg');
    await A.evaluate(async () => {
      const c = document.createElement('canvas');
      c.width = 2400;
      c.height = 1600;
      const g = c.getContext('2d');
      const grad = g.createLinearGradient(0, 0, 2400, 1600);
      grad.addColorStop(0, '#25c2a0');
      grad.addColorStop(1, '#0a0e17');
      g.fillStyle = grad;
      g.fillRect(0, 0, 2400, 1600);
      for (let i = 0; i < 400; i++) {
        g.fillStyle = `hsl(${(i * 37) % 360} 70% 60%)`;
        g.beginPath();
        g.arc((i * 97) % 2400, (i * 53) % 1600, 10 + (i % 40), 0, 7);
        g.fill();
      }
      const b = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.95));
      window.__testPhoto = new Uint8Array(await b.arrayBuffer());
    });
    const photo = Buffer.from(await A.evaluate(() => Array.from(window.__testPhoto)));
    writeFileSync(jpg, photo);
    log(`A: a ${photo.length}-byte 2400x1600 photo`);
    await A.click(tid('chat-attach'));
    const [chooser] = await Promise.all([A.waitForEvent('filechooser'), A.click(tid('chat-attach-photo'))]);
    await chooser.setFiles(jpg);
    await A.waitForFunction(() => [...document.querySelectorAll('[data-testid="chat-msg"][data-dir="out"]')].some((m) => m.querySelector('[data-testid="chat-photo"]') && ['sent'].includes(m.dataset.state)), null, { timeout: 10 * 60000 });
    log('A: photo sent');
    // voice (Chrome's test microphone), 3 seconds
    await A.click(tid('chat-mic'));
    await A.waitForSelector(tid('chat-recording'));
    await sleep(3000);
    await A.click(tid('chat-rec-send'));
    await A.waitForFunction(() => [...document.querySelectorAll('[data-testid="chat-msg"][data-dir="out"]')].some((m) => m.querySelector('[data-testid="chat-voice"]') && m.dataset.state === 'sent'), null, { timeout: 10 * 60000 });
    log('A: voice sent');
    // a poll
    await A.click(tid('chat-attach'));
    await A.click(tid('chat-attach-poll'));
    await A.fill(tid('poll-q'), 'Lunch at noon?');
    const opts = await A.$$(tid('poll-opt'));
    await opts[0].fill('Yes');
    await opts[1].fill('No');
    await A.click(tid('poll-send'));
    await A.waitForSelector(tid('chat-poll'), { timeout: 120000 });
    await shot(A, 'live-chat-A-20-rich-sent');
    // B: formatting, the photo whole, the voice, the poll; B votes, reacts and replies
    await openMessages(B);
    await B.click(`[data-testid="chat-row"][data-name="${nameA}"]`);
    await waitScreen(B, 'chatThread');
    await waitIn(B, 'bold');
    await B.waitForFunction(() => [...document.querySelectorAll('[data-testid="chat-msg"][data-dir="in"] strong')].some((s) => s.textContent === 'bold'), null, { timeout: 60000 });
    await B.waitForFunction(() => {
      const img = document.querySelector('[data-testid="chat-msg"][data-dir="in"] [data-testid="chat-photo"]');
      return img && img.complete && img.naturalWidth > 0;
    }, null, { timeout: 15 * 60000 });
    const dims = await B.evaluate(() => { const i = document.querySelector('[data-testid="chat-photo"]'); return [i.naturalWidth, i.naturalHeight]; });
    if (Math.max(...dims) > 1600) throw new Error(`B got a ${dims} photo: it was not made smaller`);
    log(`B: the photo arrived whole, ${dims.join('x')}`);
    await B.waitForSelector('[data-testid="chat-msg"][data-dir="in"] [data-testid="chat-voice"]', { timeout: 15 * 60000 });
    log('B: the voice message arrived');
    await B.waitForSelector(tid('chat-poll'), { timeout: 10 * 60000 });
    await B.click(`${tid('chat-poll')} [data-testid="chat-poll-opt"]`);
    // react to the photo (menu), reply to the formatted message (menu → Reply)
    const photoMsg = B.locator('[data-testid="chat-msg"][data-dir="in"]', { has: B.locator(tid('chat-photo')) });
    await photoMsg.click({ button: 'right' });
    await B.click(`${tid('chat-react-pick')}:nth-child(2)`);
    const boldMsg = B.locator('[data-testid="chat-msg"][data-dir="in"]', { hasText: 'italic' });
    await boldMsg.click({ button: 'right' });
    await B.click(tid('chat-reply'));
    await B.waitForSelector(tid('chat-reply-bar'));
    await sendText(B, 'Replying to your formatted one ✍️');
    await sleep(1500);
    await shot(B, 'live-chat-B-20-rich');
    // A: the reaction, the vote and the reply (with its quote)
    await openMessages(A);
    await A.click(`[data-testid="chat-row"][data-name="${nameB}"]`);
    await waitScreen(A, 'chatThread');
    await waitIn(A, 'Replying to your formatted one');
    await A.waitForSelector(tid('chat-quote'), { timeout: 60000 });
    await A.waitForSelector(tid('chat-reacts'), { timeout: 5 * 60000 });
    await A.waitForFunction(() => /Votes: 1/.test(document.querySelector('[data-testid="chat-poll"]')?.textContent || ''), null, { timeout: 5 * 60000 });
    log('A: has the reply, the reaction and the vote');
    await shot(A, 'live-chat-A-21-rich-back');
    // a tip: "/tip 0.0001" opens the wallet's Send, filled in; nothing goes until the review is approved
    const before = BigInt((await total(A, 0)).available);
    const seen = await txIds(A);
    await A.fill(tid('chat-compose'), '/tip 0.0001');
    await A.click(tid('chat-send'));
    await waitScreen(A, 'send');
    if ((await A.inputValue(tid('send-amount'))) !== '0.0001') throw new Error('the tip did not fill Send');
    if (BigInt((await total(A, 0)).available) !== before) throw new Error('something moved before approval');
    await shot(A, 'live-chat-A-22-tip-send');
    await A.waitForFunction(() => !document.querySelector('[data-testid="review"]').disabled, null, { timeout: 60000 });
    await A.click(tid('review'));
    await waitScreen(A, 'review');
    await shot(A, 'live-chat-A-23-tip-review');
    await A.click(tid('confirm-send'));
    await A.waitForSelector(tid('auth-pw'), { timeout: 20000 });
    await A.fill(tid('auth-pw'), PW.get(A));
    await A.click(tid('auth-submit'));
    // after the approval the wallet goes back to the chat the tip began in, which shows it
    await waitScreen(A, 'chatThread', 60000);
    await waitTx(A, (t) => !seen.has(t.txId), 'A tip');
    await A.waitForSelector(tid('chat-tip'), { timeout: 120000 });
    log('A: the tip went through Send and its approval, and the chat shows it');
    await openMessages(B);
    await B.click(`[data-testid="chat-row"][data-name="${nameA}"]`);
    await waitScreen(B, 'chatThread');
    await B.waitForSelector(tid('chat-tip'), { timeout: 10 * 60000 });
    await shot(B, 'live-chat-B-21-tip');
    log('RICH PASSED');
  }

  // ---------------------------------------------------------------- a group: A creates it, invites B, both write
  if (process.env.LIVE_GROUPS !== '0') {
    const gname = `PWA test ${suffix}`;
    // One group change: no payment on the sheet, exactly its network fee, and nothing but the fee leaves.
    const groupStep = async (p, n, label, fee, click) => {
      const before = BigInt((await total(p, 0)).available);
      const seen = await txIds(p);
      await click();
      await approveIf(p, `${n}-${label}`, (sh) => (sh.pay || sh.pay2 || sh.get ? `it moves ${sh.pay || ''} ${sh.get || ''}` : groth(sh.fee) !== fee ? `fee ${sh.fee}, expected ${fee}` : !/Confirm the group change/.test(sh.title) ? `title ${sh.title}` : null));
      const tx = await waitTx(p, (t) => !seen.has(t.txId), `${n} ${label}`);
      log(`${n}: ${label} confirmed, kernel ${tx.kernel}`);
      await sleep(10000);
      await awake(p);
      const moved = before - BigInt((await total(p, 0)).available);
      if (moved !== fee) throw new Error(`${n} ${label}: BEAM moved ${moved}, the sheet said ${fee}`);
    };
    const FEE = { create: 1900000n, invite: 1450000n, join: 2600000n, leave: 2250000n, delete: 2150000n };
    // create
    await openMessages(A);
    await A.click(tid('chat-new'));
    await A.click(tid('chat-new-group'));
    await A.fill(tid('group-name'), gname);
    await shot(A, 'live-chat-A-11-new-group');
    await groupStep(A, 'A', 'create', FEE.create, () => A.click(tid('group-create')));
    await openMessages(A);
    await A.waitForSelector(`[data-testid="chat-row"][data-group="1"][data-name="${gname}"]`, { timeout: 5 * 60000 });
    await A.click(`[data-testid="chat-row"][data-group="1"][data-name="${gname}"]`);
    await waitScreen(A, 'groupThread');
    await sleep(2000);
    await shot(A, 'live-chat-A-12-group-empty');
    // invite B
    await A.click(tid('chat-menu'));
    await A.click(tid('group-members'));
    await A.fill(tid('group-invite-name'), nameB);
    await A.waitForSelector(tid('group-invite-go'), { timeout: 120000 });
    await shot(A, 'live-chat-A-13-invite');
    await groupStep(A, 'A', 'invite', FEE.invite, () => A.click(tid('group-invite-go')));
    // B accepts
    await openMessages(B);
    await B.waitForSelector(`[data-testid="group-invite"][data-name="${gname}"]`, { timeout: 5 * 60000 });
    await shot(B, 'live-chat-B-11-invited');
    await groupStep(B, 'B', 'join', FEE.join, () => B.click(`[data-testid="group-invite"][data-name="${gname}"] [data-testid="group-invite-join"]`));
    // both write
    await openMessages(A);
    await A.click(`[data-testid="chat-row"][data-group="1"][data-name="${gname}"]`);
    await waitScreen(A, 'groupThread');
    await A.waitForFunction(() => /2 members/.test(document.querySelector('.chat-head .s')?.textContent || ''), null, { timeout: 5 * 60000 });
    await sendText(A, 'Welcome to the group 👋');
    log('A: wrote to the group');
    await openMessages(B);
    await B.waitForSelector(`[data-testid="chat-row"][data-group="1"][data-name="${gname}"]`, { timeout: 5 * 60000 });
    await B.click(`[data-testid="chat-row"][data-group="1"][data-name="${gname}"]`);
    await waitScreen(B, 'groupThread');
    await waitIn(B, 'Welcome to the group');
    // the sender's name once the member list is read (until then "…", never "a former member")
    await B.waitForFunction(() => (document.querySelector('[data-testid="chat-sender"]')?.textContent || '…') !== '…', null, { timeout: 120000 });
    const sender = await B.textContent(tid('chat-sender'));
    if (sender.trim() !== `@${nameA}`) throw new Error(`B sees the group message as from "${sender}"`);
    await sendText(B, 'Thanks! Group chat works.');
    await shot(B, 'live-chat-B-12-group');
    await openMessages(A);
    await A.click(`[data-testid="chat-row"][data-group="1"][data-name="${gname}"]`);
    await waitScreen(A, 'groupThread');
    await waitIn(A, 'Group chat works');
    log('A: has B\'s answer in the group');
    await sleep(1500);
    await shot(A, 'live-chat-A-14-group');
    await A.click(tid('chat-menu'));
    await A.click(tid('group-members'));
    await A.waitForSelector(tid('group-member'), { timeout: 60000 });
    await sleep(1000);
    await shot(A, 'live-chat-A-15-members');
    await A.keyboard.press('Escape');
    // clean up: B leaves, A deletes the empty group
    await B.click(tid('chat-menu'));
    await groupStep(B, 'B', 'leave', FEE.leave, () => B.click(tid('group-leave')));
    await openMessages(A);
    await A.click(`[data-testid="chat-row"][data-group="1"][data-name="${gname}"]`);
    await waitScreen(A, 'groupThread');
    await A.click(tid('chat-menu'));
    await A.click(tid('group-members'));
    await A.waitForSelector(tid('group-delete'), { timeout: 5 * 60000 });
    await groupStep(A, 'A', 'delete', FEE.delete, () => A.click(tid('group-delete')));
    log('GROUPS PASSED');
  }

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
