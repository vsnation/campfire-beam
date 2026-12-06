// A reload of this tab (a pull down to refresh) opens the wallet that was open again, without the password, as
// long as the auto-lock would not have locked it by now: the phone asleep, or the wallet unused, for the chosen
// minutes means the password again, as before. Closing the tab or the app, a lock, a switch to another wallet,
// a delete, or an update (new code: lib/update.js) always means the password.
//
// How it is kept: the database password of the open wallet, encrypted (AES-GCM) with a key the browser made and
// will never hand out (a non-extractable CryptoKey, kept in IndexedDB so the reloaded page can use it). The
// ciphertext lives in sessionStorage: this tab's only, gone when the tab or app closes. Neither alone opens
// anything, and both are deleted at every lock. Times of use and of going out of sight are kept beside it (not
// secret) so the reloaded page can tell whether the auto-lock would have struck.

const SS = 'beam.resume.v1'; // sessionStorage: { walletId, iv, ct, activeAt, hiddenAt }
const DB = 'beam-resume';
const STORE = 'k';

function ss(win = globalThis) {
  try {
    return win.sessionStorage || null;
  } catch {
    return null;
  }
}

function idb(op) {
  return new Promise((resolve, reject) => {
    const req = globalThis.indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(STORE, op === 'get' ? 'readonly' : 'readwrite');
      const st = tx.objectStore(STORE);
      let out;
      if (op === 'get') {
        const g = st.get('key');
        g.onsuccess = () => (out = g.result);
      } else if (op === 'del') st.delete('key');
      else st.put(op, 'key');
      tx.oncomplete = () => (db.close(), resolve(out));
      tx.onerror = () => (db.close(), reject(tx.error));
    };
  });
}

const b64 = (u8) => btoa(String.fromCharCode(...u8));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function read() {
  try {
    const raw = ss() && ss().getItem(SS);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function write(v) {
  try {
    if (ss()) ss().setItem(SS, JSON.stringify(v));
  } catch {
    /* storage full or refused: no resume, the password next time */
  }
}

/** Forgets the open session: the ciphertext and the key. Every lock, switch and delete. */
export async function dropResume() {
  try {
    if (ss()) ss().removeItem(SS);
  } catch {
    /* nothing kept */
  }
  if (globalThis.indexedDB) await idb('del').catch(() => {});
}

/** Keeps the open wallet's database password for a reload of this tab (see above). */
export async function sealResume(walletId, dbPass, now = Date.now()) {
  if (!walletId || !dbPass || !ss() || !globalThis.indexedDB || !globalThis.crypto || !crypto.subtle) return;
  try {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(walletId) }, key, new TextEncoder().encode(dbPass)));
    await idb(key);
    write({ walletId, iv: b64(iv), ct: b64(ct), activeAt: now, hiddenAt: null });
  } catch {
    await dropResume();
  }
}

/** The wallet was used now (a tap, a key): kept beside the session, so a reload can judge the idle time. */
export function noteActive(now = Date.now()) {
  const v = read();
  if (v) write({ ...v, activeAt: now, hiddenAt: null });
}

/** Out of sight from now (another app, the screen off), or back in sight (null). */
export function noteHidden(at) {
  const v = read();
  if (v) write({ ...v, hiddenAt: at });
}

/**
 * On a reload: the database password of wallet `walletId`, when this tab kept one and the auto-lock (idle or out
 * of sight for `autoLockMs`) would not have locked it yet; otherwise null, and everything kept is deleted.
 */
export async function takeResume(walletId, autoLockMs, now = Date.now()) {
  const v = read();
  if (!v) return null;
  const since = v.hiddenAt || v.activeAt;
  const fresh = v.walletId === walletId && Number.isFinite(since) && now - since >= 0 && now - since < autoLockMs;
  if (!fresh || !globalThis.indexedDB || !globalThis.crypto || !crypto.subtle) {
    await dropResume();
    return null;
  }
  try {
    const key = await idb('get');
    if (!key) throw new Error('no key'); // i18n-ignore: internal, never shown
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(v.iv), additionalData: new TextEncoder().encode(walletId) }, key, unb64(v.ct));
    return new TextDecoder().decode(pt);
  } catch {
    await dropResume();
    return null;
  }
}

/** Keeps the times current: taps and keys (at most every 10 s), and going out of and back into sight. */
export function installResumeClock({ doc = globalThis.document, win = globalThis.window, now = () => Date.now() } = {}) {
  let last = 0;
  const active = () => {
    const t = now();
    if (t - last < 10000) return;
    last = t;
    noteActive(t);
  };
  win.addEventListener('pointerdown', active, { passive: true });
  win.addEventListener('keydown', active, { passive: true });
  // A reload hides the page on its way out: that is the reload itself, not the phone going to sleep, and must not
  // count as a fresh moment of use (the page is told it is leaving, with pagehide, just before).
  let leaving = false;
  win.addEventListener('pagehide', () => (leaving = true));
  win.addEventListener('pageshow', () => (leaving = false));
  doc.addEventListener('visibilitychange', () => {
    if (leaving) return;
    if (doc.visibilityState === 'hidden') noteHidden(now());
    else {
      // back in sight: the auto-lock judges how long it was away; if it did not lock, this counts as use
      const v = read();
      if (v && v.hiddenAt) write({ ...v, hiddenAt: null, activeAt: now() });
    }
  });
}

// Screens a reload comes back to (with what they were opened with); any other (a payment's review, its status, a
// form half filled) comes back to Home.
const ROUTES = new Set(['home', 'activity', 'settings', 'messages', 'chatThread', 'groupThread', 'dapps', 'names', 'receive', 'airdrop']);

/** The screen now on, for a reload to come back to (only a simple one; see ROUTES). */
export function noteRoute(name, params = {}) {
  const v = read();
  if (!v) return;
  let route = null;
  if (ROUTES.has(name)) {
    try {
      const p = JSON.parse(JSON.stringify(params || {}));
      route = { name, params: p && typeof p === 'object' && !Array.isArray(p) ? p : {} };
    } catch {
      route = null;
    }
  }
  write({ ...v, route });
}

/** The screen a resumed reload opens, or null (Home). */
export function takeRoute() {
  const v = read();
  return v && v.route && ROUTES.has(v.route.name) ? v.route : null;
}
