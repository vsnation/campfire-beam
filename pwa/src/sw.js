/* BEAM Campfire service worker (the "loader").
 *
 * It serves the app only from a release it verified itself:
 *   - release.json is signed (ECDSA P-256 / SHA-256) by the BEAM Campfire
 *     release key, whose public half is built into this file;
 *   - manifest.json must hash to the value in release.json;
 *   - every file must match its size and SHA-256 in manifest.json.
 *
 * First install: files are downloaded (6 at a time, largest first) into a staging cache and
 * each is kept only after its hash matched. The install can be interrupted
 * (app closed, connection lost) and continues where it stopped: files already
 * staged are re-checked and kept. Nothing is served until the whole signed
 * release verified. Progress is written to the meta cache, where the page
 * reads it to show "x of y files checked".
 *
 * Installed: every app file comes from the verified copy and nothing else.
 * A path that is not in the release gets a 404 from here, never a network
 * request, so the app keeps working when its web address is down, returns 404
 * everywhere or serves a parking page. Later releases are downloaded and
 * verified only on request ("check-update": the Check for updates button)
 * into a separate cache, and become the served copy only on "apply-update",
 * which only the Update button sends. "discard-update" (Delete this download)
 * forgets a staged release and deletes its cache; a later check fetches it again.
 *
 * Update sources (lib/update_sources.js, inlined below): this app's own
 * address, the public copies the installed release names, and an address the
 * person added. A tapped check asks all of them at once and keeps the newest
 * signed release (on a tie, the own address's), so an address that keeps
 * serving an old release cannot hide a newer one. Files from any source go into
 * this app's own cache under its own scope URLs, each only after its hash matched.
 * A release from anywhere but the own address must run under THIS loader (a
 * service worker comes only from its own address), so it is staged only when
 * it ships this loader or one that serves pages the same way (loader_compat).
 *
 * Every response gets the security headers (COOP/COEP for the engine's
 * SharedArrayBuffer, CSP, CORP): a response from the cache would carry none.
 * When the person uses their own BEAM node, its wss origin - exactly that one -
 * is added to connect-src for every page and worker served ("set-node", kept
 * in the meta cache). node_probe.html, the frame that checks an address before
 * it is saved, gets a policy that allows only the address it is checking
 * (lib/node_address.js, inlined below), and only as a frame of this app.
 *
 * dApp frames: a navigation to dapp-run/<policy>/... is answered with the
 * frame document built from the verified dapp-frame.js and the frame's own
 * headers (lib/dapps/frame_policy.js, inlined below): a sandboxed, opaque
 * origin with its own CSP. Nothing for that route ever comes from the network.
 *
 * BEAM's DApp Store packages kept next to the app (dapp-store/<IPFS hash>.dapp, lib/dapps/store_install.js):
 * fetched from this address when the page asks, and handed over as data only (a download type, nosniff,
 * a sandbox policy; a navigation to one gets a 404), so a package can never be served as a page of this
 * app. The page uses one only after it hashed to the IPFS hash its publisher recorded on chain.
 *
 * Not intercepted (they go to the network, and only when the app asks):
 * release.json/.sig, manifest.json, the loader script, the recovery snapshot,
 * the explorer status and dev-server paths. The BEAM node is a WebSocket,
 * which never passes here.
 *
 * This file carries nothing release-specific (no version), so its bytes - and
 * its content-addressed name, sw-<hash>.js - stay the same across releases
 * unless the loader itself changes. A legitimate deployment therefore never
 * changes the bytes at a loader URL a phone has registered, which is what
 * lets the page treat any such change as a warning sign (lib/loader.js).
 *
 * The build (tools/build.mjs) fills in the placeholders and inlines
 * lib/release.js where marked.
 */
'use strict';

const RELEASE_PUBLIC_JWK = /*__RELEASE_PUBLIC_JWK__*/ null;
const SECURITY_HEADERS = /*__SECURITY_HEADERS__*/ {};
const MIME = /*__MIME__*/ {};

/*__INLINE_RELEASE_JS__*/

/*__INLINE_UPDATE_SOURCES_JS__*/

/*__INLINE_FRAME_POLICY_JS__*/

/*__INLINE_NODE_ADDRESS_JS__*/

const META_CACHE = 'campfire-meta';
const scopeUrl = new URL(self.registration.scope);
const STATE_KEY = new URL('__campfire_state', scopeUrl).href;
const PROGRESS_KEY = new URL('__campfire_install', scopeUrl).href;
const OWN_NODE_KEY = new URL('__campfire_node', scopeUrl).href;
const PASSTHROUGH = [/^release\.json$/, /^release\.sig$/, /^manifest\.json$/, /^sw(-[0-9a-f]+)?\.js$/, /^recovery\//, /^explorer\//, /^__dev\//, /^_headers$/];
const PARALLEL = 6;
const FRAME_SCRIPT = 'dapp-frame.js';
const FILE_TIMEOUT_MS = 90000; // per file: a stalled connection fails the run, which can then resume
const PROBE_TIMEOUT_MS = 30000; // release.json/.sig/manifest.json at one update source, then the next
const MAX_META_BYTES = 4 * 1024 * 1024; // release.json, release.sig or manifest.json larger than this is not ours
// The page <-> loader contract. Raise it when page code starts to rely on
// something only a newer loader does (a message, a route, a header): it is
// part of LOADER_COMPAT, so such a release then installs only from the own
// address, where its loader comes along.
// 3: the DApp Store's dapp-store/ route (the page's store installs rely on it).
const LOADER_API = /*__LOADER_API__*/ 3;
// Hash of what this loader does to pages (security headers, MIME types, dApp
// frame policy, the own-node policy, LOADER_API), filled in by the build; release.json carries the
// same value for the release's own loader (see loaderCompatible()).
const LOADER_COMPAT = /*__LOADER_COMPAT__*/ null;
const LOADER_NAME = self.location.pathname.split('/').pop();

let stateCache = null;
let ownNodeCache; // the person's own node "host:port", null for BEAM's pool; undefined until read
let updateRun = null;
let updateRunOnly = false;

// The keys that let a reloaded page open the wallet again (lib/session_resume.js): in this worker's memory only,
// never in any storage, so nothing on disk opens anything; gone when the browser stops this worker (the app
// closed or asleep). Each is handed out once and forgotten; a page drops its own at every lock.
const RESUME_MAX = 8;
const RESUME_TAB = /^[0-9a-f]{32}$/;
const resumeHeld = new Map(); // tab -> { key: ArrayBuffer(32), until }
// Every read-modify-write of the loader's state (apply-update, discard-update, a check's staging and
// pending writes): one at a time, so no write is lost and cleanup never deletes a copy still in use.
let stateTurn = Promise.resolve();
const exclusive = (fn) => { const r = stateTurn.then(fn); stateTurn = r.then(() => {}, () => {}); return r; };
const updateListeners = new Set();
let installAbort = null;

function mimeFor(path) {
  const i = path.lastIndexOf('.');
  return (i >= 0 && MIME[path.slice(i).toLowerCase()]) || 'application/octet-stream';
}

async function readState() {
  if (stateCache) return stateCache;
  const c = await caches.open(META_CACHE);
  const r = await c.match(STATE_KEY);
  stateCache = r ? await r.json() : { current: null, pending: null };
  return stateCache;
}

async function writeState(st) {
  const c = await caches.open(META_CACHE);
  await c.put(STATE_KEY, new Response(JSON.stringify(st), { headers: { 'Content-Type': 'application/json' } }));
  stateCache = st;
}

async function readOwnNode() {
  if (ownNodeCache !== undefined) return ownNodeCache;
  let saved = null;
  try {
    const r = await (await caches.open(META_CACHE)).match(OWN_NODE_KEY);
    saved = r ? await r.json() : null;
  } catch {
    saved = null;
  }
  const n = saved && saved.node ? normalizeNodeAddress(saved.node) : null;
  ownNodeCache = n && n.ok ? n.address : null;
  return ownNodeCache;
}

async function writeOwnNode(address) {
  const c = await caches.open(META_CACHE);
  if (address) await c.put(OWN_NODE_KEY, new Response(JSON.stringify({ node: address }), { headers: { 'Content-Type': 'application/json' } }));
  else await c.delete(OWN_NODE_KEY);
  ownNodeCache = address;
}

/** The security headers, with the person's own node (if any) in connect-src. */
function pageHeaders(ownNode) {
  return ownNode ? { ...SECURITY_HEADERS, 'Content-Security-Policy': cspWithNode(SECURITY_HEADERS['Content-Security-Policy'], ownNode) } : SECURITY_HEADERS;
}

/** What the first-run screen shows. The page reads it from the meta cache. */
async function writeProgress(p) {
  try {
    const c = await caches.open(META_CACHE);
    await c.put(PROGRESS_KEY, new Response(JSON.stringify({ ...p, at: Date.now() }), { headers: { 'Content-Type': 'application/json' } }));
  } catch {
    /* progress is only for the screen */
  }
}

function relPath(url) {
  let p = url.pathname;
  if (!p.startsWith(scopeUrl.pathname)) return null;
  p = p.slice(scopeUrl.pathname.length);
  if (p === '' || p.endsWith('/')) p += 'index.html';
  try {
    return decodeURIComponent(p);
  } catch {
    return null;
  }
}

/** Reads a response body, giving up once it is larger than max bytes. */
async function readCapped(r, max, tooBig) {
  const announced = Number(r.headers.get('content-length'));
  if (Number.isFinite(announced) && announced > max) throw tooBig();
  if (!r.body || !Number.isFinite(max)) return new Uint8Array(await r.arrayBuffer());
  const reader = r.body.getReader();
  const parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      reader.cancel().catch(() => {});
      throw tooBig();
    }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

/**
 * One file of a release from base (this app's folder or another copy).
 * No cookies and no referrer, wherever it is: the app sets no cookies, and one
 * set for the parent domain by any site under it (a large one makes the CDN
 * refuse the request) must not ride along and stop updates. Another copy must
 * send CORS headers, or the browser hands nothing over (reported as unreachable).
 */
async function fetchBytes(base, path, { signal = null, timeoutMs = FILE_TIMEOUT_MS, max = Infinity, tooBig = null } = {}) {
  const url = new URL(path, base);
  const own = url.origin === self.location.origin;
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  if (signal) {
    if (signal.aborted) ctl.abort();
    else signal.addEventListener('abort', onAbort);
  }
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const where = own ? '' : ` from ${url.host}`;
  try {
    let r;
    try {
      r = await fetch(url.href, { cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: ctl.signal });
    } catch {
      throw new ReleaseError('unreachable', `Could not download ${path}${where}.`);
    }
    if (!r.ok) throw new ReleaseError('unreachable', `${path}${where}: HTTP ${r.status}`);
    try {
      return await readCapped(r, max, tooBig || (() => new ReleaseError('unreachable', `${path}${where} is far larger than a BEAM Campfire release file.`)));
    } catch (e) {
      if (e instanceof ReleaseError) throw e;
      throw new ReleaseError('unreachable', `The download of ${path}${where} was interrupted.`);
    }
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

/** release.json + its signature + manifest.json from base, verified (readRelease in lib/update_sources.js). */
function fetchVerifiedRelease(base, { signal = null, timeoutMs = FILE_TIMEOUT_MS } = {}) {
  return readRelease((path) => fetchBytes(base, path, { signal, timeoutMs, max: MAX_META_BYTES }), RELEASE_PUBLIC_JWK);
}

const cacheNameFor = (release) => `campfire-${release.version}-${release.manifest_sha256.slice(0, 16)}`;

/**
 * Downloads and verifies every file of a release into its own cache.
 * Resumable: entries already in that cache are re-checked against the manifest
 * and kept. The cache is recorded as state.staging so cleanup keeps it, and it
 * is never served until it has become state.current (first install, every
 * file verified) or state.pending and then current (Update button).
 */
async function stageRelease({ release, manifest }, { base = scopeUrl, signal = null, report = null } = {}) {
  const cacheName = cacheNameFor(release);
  await exclusive(async () => {
    const st = await readState();
    if (st.staging !== cacheName) await writeState({ ...st, staging: cacheName });
  });
  const cache = await caches.open(cacheName);
  const files = manifest.files;
  const totalBytes = files.reduce((a, f) => a + f.size, 0);
  const prog = { state: 'downloading', version: release.version, total: files.length, totalBytes, done: 0, doneBytes: 0, resumed: 0, error: null };
  const todo = [];
  for (const f of files) {
    const key = new URL(f.path, scopeUrl).href;
    const hit = await cache.match(key);
    if (hit) {
      try {
        await verifyFile(f, new Uint8Array(await hit.arrayBuffer()));
        prog.done++;
        prog.doneBytes += f.size;
        prog.resumed++;
        continue;
      } catch {
        await cache.delete(key);
      }
    }
    todo.push(f);
  }
  if (report) await report(prog);
  // Biggest first, so the engine (5.8 MB) is not the last thing left on a slow line.
  todo.sort((a, b) => b.size - a.size);
  let next = 0;
  let failure = null;
  const run = new AbortController();
  const onOuterAbort = () => run.abort();
  if (signal) signal.addEventListener('abort', onOuterAbort);
  const worker = async () => {
    while (!failure && next < todo.length) {
      const f = todo[next++];
      try {
        // Never more than the signed size: a larger answer fails the check without being read whole.
        const bytes = await fetchBytes(base, f.path, { signal: run.signal, max: f.size, tooBig: () => new ReleaseError('file_mismatch', `A file in this update (${f.path}) is not the one that was signed.`) });
        await verifyFile(f, bytes);
        await cache.put(new URL(f.path, scopeUrl).href, new Response(bytes, { headers: { 'Content-Type': mimeFor(f.path) } }));
        prog.done++;
        prog.doneBytes += f.size;
        if (report) await report(prog);
      } catch (e) {
        if (!failure) failure = e;
        run.abort();
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(PARALLEL, todo.length) }, worker));
  } finally {
    if (signal) signal.removeEventListener('abort', onOuterAbort);
  }
  if (failure) throw failure;
  const map = {};
  for (const f of files) map[f.path] = f.sha256;
  return {
    version: release.version,
    cache: cacheName,
    files: map,
    manifestSha: release.manifest_sha256,
    created: createdOf(release), // the release's signed date, for "released ..." and the age warning
    verifiedAt: Date.now(),
    // Where the next check looks, from the signed release; the loader that ships with it; and
    // what that loader does to pages (see loaderCompatible()).
    sources: releaseSources(release),
    loader: typeof release.loader === 'string' ? release.loader : null,
    loaderCompat: typeof release.loader_compat === 'string' ? release.loader_compat : null,
  };
}

async function cleanup(st) {
  const keep = new Set([META_CACHE, st.current && st.current.cache, st.pending && st.pending.cache, st.staging].filter(Boolean));
  for (const name of await caches.keys()) if (name.startsWith('campfire-') && !keep.has(name)) await caches.delete(name);
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const st = await readState();
      if (!st.current) {
        // First install: nothing is served until a signed release verified.
        installAbort = new AbortController();
        const signal = installAbort.signal;
        try {
          await writeProgress({ state: 'checking', done: 0, total: 0, doneBytes: 0, totalBytes: 0, error: null });
          const rel = await fetchVerifiedRelease(scopeUrl, { signal });
          let last = null;
          const current = await stageRelease(rel, { signal, report: (p) => writeProgress((last = p)) });
          const now = await readState();
          await writeState({ ...now, current, pending: null, staging: null, lastRefusal: null });
          await writeProgress({ ...(last || {}), state: 'done', version: current.version, error: null });
        } catch (e) {
          const code = signal.aborted ? 'stopped' : (e && e.code) || 'error';
          await writeProgress({ state: 'failed', error: { code, message: String((e && e.message) || e) } });
          throw e;
        } finally {
          installAbort = null;
        }
      }
      // Another loader (the page registers one only after an Update the person
      // approved) changes how files are served, never which files: it keeps
      // the verified copy.
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const st = await readState();
      await cleanup(st);
      await self.clients.claim();
    })(),
  );
});

function withHeaders(resp, path, base = SECURITY_HEADERS) {
  const h = new Headers(base);
  h.set('Content-Type', mimeFor(path));
  h.set('Cache-Control', 'no-cache');
  return new Response(resp.body, { status: 200, headers: h });
}

async function serve(request, path) {
  const st = await readState();
  if (!st.current) return fetch(request); // not installed yet: no page is controlled by this worker then
  if (Object.prototype.hasOwnProperty.call(st.current.files, path)) {
    const cache = await caches.open(st.current.cache);
    const hit = await cache.match(new URL(path, scopeUrl).href);
    if (hit && path === NODE_PROBE_PAGE) return probeResponse(request, hit);
    if (hit) return withHeaders(hit, path, pageHeaders(await readOwnNode()));
  }
  // Installed: only the verified copy is served; nothing is fetched from the web address.
  return new Response('Not part of this BEAM Campfire release.', { status: 404, headers: { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' } });
}

/** The node check frame: only as a frame, and allowed to reach only the address in its query. */
function probeResponse(request, hit) {
  const n = normalizeNodeAddress(new URL(request.url).searchParams.get('node'));
  if (request.destination !== 'iframe' || !n.ok) return notInRelease();
  const h = new Headers(SECURITY_HEADERS);
  h.set('Content-Security-Policy', probeCsp(n.address));
  h.set('Content-Type', mimeFor(NODE_PROBE_PAGE));
  h.set('Cache-Control', 'no-store');
  return new Response(hit.body, { status: 200, headers: h });
}

const notInRelease = () => new Response('Not part of this BEAM Campfire release.', { status: 404, headers: { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' } });

const STORE_MIRROR = 'dapp-store/';
const STORE_PACKAGE = /^dapp-store\/Qm[1-9A-HJ-NP-Za-km-z]{44}\.dapp$/;
const storeHeaders = (length) => ({
  'Content-Type': 'application/octet-stream',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
  ...(length ? { 'Content-Length': length } : {}),
});

/** A DApp Store package from this address, as data only. */
async function storePackage(request) {
  if (request.mode === 'navigate') return notInRelease();
  let r;
  try {
    r = await fetch(request.url, { cache: 'no-store', credentials: 'omit', redirect: 'error' });
  } catch {
    return new Response(null, { status: 502, headers: storeHeaders() });
  }
  if (!r.ok) return new Response(null, { status: r.status === 404 ? 404 : 502, headers: storeHeaders() });
  return new Response(r.body, { status: 200, headers: storeHeaders(r.headers.get('content-length')) });
}

/** A dApp frame document: the verified bootstrap under a fresh nonce, with the frame's own headers. */
async function serveFrame(request, policy) {
  if (request.mode !== 'navigate') return notInRelease();
  const st = await readState();
  if (!st.current || !Object.prototype.hasOwnProperty.call(st.current.files, FRAME_SCRIPT)) return notInRelease();
  const cache = await caches.open(st.current.cache);
  const hit = await cache.match(new URL(FRAME_SCRIPT, scopeUrl).href);
  if (!hit) return notInRelease();
  const nonce = newNonce();
  return new Response(frameDocument(await hit.text(), nonce), { status: 200, headers: frameHeaders(policy, nonce) });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const path = relPath(url);
  if (path === null || PASSTHROUGH.some((r) => r.test(path))) return;
  if (path.startsWith(FRAME_ROUTE)) {
    const policy = frameRouteFor(path);
    event.respondWith(policy ? serveFrame(req, policy) : Promise.resolve(notInRelease()));
    return;
  }
  if (path.startsWith(STORE_MIRROR)) {
    event.respondWith(STORE_PACKAGE.test(path) ? storePackage(req) : Promise.resolve(notInRelease()));
    return;
  }
  event.respondWith(serve(req, path));
});

/**
 * "Check for updates": asks every source (findUpdate in lib/update_sources.js)
 * and stages the newest release it may install. added: addresses the person
 * added; only: ask no public copy, just this app's address and those. progress(p) gets {step: 'asking', total, answered} while the sources
 * answer, then {step: 'downloading', host, own, version, done, total}.
 */
async function checkUpdate({ added = [], only = false, progress = null } = {}) {
  const st = await readState();
  if (!st.current) return { result: 'none' };
  const say = (p) => {
    if (progress) progress(p);
  };
  // only: the person turned the public copies off (Settings): this app's address and the one they added, nothing else.
  const builtins = only ? [] : Array.isArray(st.current.sources) ? st.current.sources : BUILTIN_SOURCES;
  const sources = updateSources({ own: scopeUrl.href, builtins, added });
  const ownFrom = { host: scopeUrl.host, own: true };
  let answered = 0;
  say({ step: 'asking', total: sources.length, answered });
  const r = await findUpdate({
    sources,
    installed: { version: st.current.version, manifestSha: st.current.manifestSha, created: st.current.created || null },
    pending: st.pending ? { version: st.pending.version, manifestSha: st.pending.manifestSha, from: st.pending.from || ownFrom } : null,
    loader: { name: LOADER_NAME, compat: LOADER_COMPAT },
    onAnswer: () => say({ step: 'asking', total: sources.length, answered: ++answered }),
    fetchRelease: (src) => fetchVerifiedRelease(src.url, { timeoutMs: PROBE_TIMEOUT_MS }),
    stage: async (src, rel) => {
      const staged = await stageRelease(rel, {
        base: src.url,
        report: (p) => say({ step: 'downloading', host: src.host, own: src.own, version: rel.release.version, done: p.done, total: p.total }),
      });
      await exclusive(async () => {
        const now = await readState();
        const next = { ...now, pending: { ...staged, from: { host: src.host, own: src.own } }, staging: null, lastRefusal: null };
        await writeState(next);
        await cleanup(next);
      });
    },
  });
  if (r.result === 'refused') {
    await exclusive(async () => {
      const now = await readState();
      await writeState({ ...now, lastRefusal: { at: Date.now(), reason: r.reason, version: r.version || undefined, host: r.from && !r.from.own ? r.from.host : undefined } });
    });
  }
  return r;
}

/**
 * Switches to the staged release. A release whose loader this one cannot
 * stand in for (loaderCompatible) is switched to only when the page says its
 * own address just served that loader with the signed bytes (loaderReady): the
 * page then moves to it right after the reload. Otherwise it stays staged.
 */
async function applyUpdate({ loaderReady = false } = {}) {
  const st = await readState();
  if (!st.pending) return { result: 'none' };
  const p = st.pending;
  const compatible = loaderCompatible({ loader: p.loader, loader_compat: p.loaderCompat }, { name: LOADER_NAME, compat: LOADER_COMPAT });
  if (!compatible && !loaderReady) {
    const l = releaseLoaderOf(p);
    return { result: 'needs_loader', version: p.version, loader: l && l.path, loaderSha256: l && l.sha256 };
  }
  // A release still downloading (a check found a newer one) keeps its marker, so cleanup keeps its files.
  const next = { current: p, pending: null, staging: st.staging || null, lastRefusal: null, previous: st.current && st.current.version };
  await writeState(next);
  await cleanup(next);
  return { result: 'applied', version: next.current.version, from: p.from || null };
}

/**
 * "Delete this download" (issue #78): forgets the release that was downloaded and verified but not
 * applied, and deletes its cache (and any half-staged one), so a later check downloads it again from
 * whichever source answers. Refused while a check runs: it may be staging that very release. The
 * installed copy is never touched. An older page never sends this: it reads `features` in status.
 */
async function discardUpdate() {
  if (updateRun) return { result: 'busy' };
  const st = await readState();
  if (!st.current || (!st.pending && !st.staging)) return { result: 'none' };
  const version = st.pending ? st.pending.version : null;
  const next = { ...st, pending: null, staging: null };
  await writeState(next);
  await cleanup(next);
  return { result: 'discarded', version };
}

/** The loader file the installed release ships, with its signed SHA-256 (for the page's move to it). */
function releaseLoaderOf(rec) {
  if (!rec || !rec.files) return null;
  const path = rec.loader || Object.keys(rec.files).find((f) => /^sw(-[0-9a-f]+)?\.js$/.test(f));
  return path && rec.files[path] ? { path, sha256: rec.files[path] } : null;
}

self.addEventListener('message', (event) => {
  const type = event.data && event.data.type;
  if (type === 'abort-install') {
    // The first-run screen saw no progress for a while: end this run now. The
    // page registers again, and the next run resumes from what was verified.
    if (installAbort) installAbort.abort();
    return;
  }
  if (type === 'skip-waiting') {
    // The page moves to this loader once, after an Update the person approved.
    // Chrome can drop the skipWaiting() made during install when the old loader
    // is busy with the page's reload (measured: this loader then waited five
    // minutes behind the old one), so the page asks again once it is waiting.
    event.waitUntil(self.skipWaiting());
    return;
  }
  if (type === 'resume-touch') return; // the open app keeping this worker (and a held key) alive
  const port = event.ports && event.ports[0];
  if (!port) return;
  if (type === 'resume-hold' || type === 'resume-take' || type === 'resume-drop') {
    const tab = typeof event.data.tab === 'string' && RESUME_TAB.test(event.data.tab) ? event.data.tab : null;
    if (!tab) return port.postMessage({ result: 'refused' });
    if (type === 'resume-hold') {
      const key = event.data.key;
      const until = Number(event.data.until);
      if (!(key instanceof ArrayBuffer) || key.byteLength !== 32 || !Number.isFinite(until)) return port.postMessage({ result: 'refused' });
      resumeHeld.delete(tab);
      resumeHeld.set(tab, { key, until: Math.min(until, Date.now() + 3600000) });
      while (resumeHeld.size > RESUME_MAX) resumeHeld.delete(resumeHeld.keys().next().value);
      return port.postMessage({ result: 'held' });
    }
    const held = resumeHeld.get(tab);
    resumeHeld.delete(tab);
    if (type === 'resume-drop') return port.postMessage({ result: 'dropped' });
    return port.postMessage(held && Date.now() < held.until ? { result: 'ok', key: held.key } : { result: 'none' });
  }
  event.waitUntil(
    (async () => {
      try {
        if (type === 'status') {
          const st = await readState();
          port.postMessage({
            loader: LOADER_NAME,
            api: LOADER_API,
            // What this loader can do beyond its LOADER_API level, for a page to offer it only then
            // (a new message is not a reason to raise LOADER_API: that would tie the release to its address).
            features: ['discard-update', 'only-chosen', 'resume-hold'],
            compat: LOADER_COMPAT,
            current: st.current && st.current.version,
            currentFrom: (st.current && st.current.from) || null,
            currentCreated: (st.current && st.current.created) || null,
            pending: st.pending && st.pending.version,
            pendingFrom: (st.pending && st.pending.from) || null,
            pendingCreated: (st.pending && st.pending.created) || null,
            currentFiles: st.current ? Object.keys(st.current.files).length : 0,
            releaseLoader: releaseLoaderOf(st.current),
            sources: st.current ? updateSources({ own: scopeUrl.href, builtins: Array.isArray(st.current.sources) ? st.current.sources : BUILTIN_SOURCES }).map((x) => ({ host: x.host, kind: x.kind })) : [],
            lastRefusal: st.lastRefusal || null,
          });
        } else if (type === 'check-update') {
          // One check at a time; every page that asks hears its progress and its answer.
          const added = Array.isArray(event.data.added) ? event.data.added.slice(0, MAX_ADDED_SOURCES) : [];
          const only = event.data.only === true;
          // A check under way with the public copies the other way round is let finish first: a check asked
          // with them off never joins one that asks them.
          while (updateRun && updateRunOnly !== only) await updateRun.catch(() => {});
          if (event.data.progress === true) updateListeners.add(port);
          if (!updateRun) {
            updateRunOnly = only;
            updateRun = checkUpdate({ added, only, progress: (p) => updateListeners.forEach((l) => l.postMessage({ progress: p })) }).finally(() => {
              updateRun = null;
              updateListeners.clear();
            });
          }
          const r = await updateRun;
          updateListeners.delete(port);
          port.postMessage(r);
        } else if (type === 'apply-update') {
          port.postMessage(await exclusive(() => applyUpdate({ loaderReady: event.data.loaderReady === true })));
        } else if (type === 'discard-update') {
          port.postMessage(await exclusive(() => discardUpdate()));
        } else if (type === 'set-node') {
          // The person's own node (or null for BEAM's pool): from the next page load on, in connect-src.
          const raw = event.data.node;
          const n = raw == null ? null : normalizeNodeAddress(raw);
          if (n && !n.ok) port.postMessage({ result: 'refused', reason: n.error });
          else {
            await writeOwnNode(n ? n.address : null);
            port.postMessage({ result: 'saved', node: n ? n.address : null });
          }
        } else {
          port.postMessage({ result: 'error', reason: 'unknown request' });
        }
      } catch (e) {
        port.postMessage({ result: 'error', reason: String((e && e.message) || e) });
      }
    })(),
  );
});

// ---------------------------------------------------------------- notifications (lib/notify.js)
//
// Everything a notification says is worked out by the page, on this device, from the wallet's own
// data; nothing comes from a server (there is no push subscription). Two things happen here:
//   - a tap on a notification opens the app (or brings it to front) at the screen it names: only
//     "#open=<screen>[&tx=<hex>]" within this app's scope, nothing else;
//   - when the browser wakes this worker for Periodic Background Sync (Chrome / Edge, an installed
//     app), the reminders the page left for later ('w:<id>:notify-reminders' in the app's own
//     store) that are due are shown, if notifications and "Reminders when BEAM Campfire is closed"
//     (prefs.notify.wakeUps) are still on, and then forgotten. With that switch off (the
//     default), a wake-up shows nothing and asks the browser for no more of them.

const OPEN_LINK = /^#open=[a-zA-Z]+(&tx=[0-9a-f]{1,128})?$/;
const APP_DB = 'beam-campfire-app';
const APP_STORE = 'kv';
const REMINDERS_SUFFIX = ':notify-reminders';
const SYNC_TAG = 'campfire-reminders'; // lib/notify.js SYNC_TAG

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const link = typeof data.url === 'string' && OPEN_LINK.test(data.url) ? data.url : '#open=home';
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const inScope = wins.filter((c) => c.url.startsWith(scopeUrl.href));
      if (inScope.length) {
        const c = inScope.find((w) => w.focused) || inScope[0];
        c.postMessage({ type: 'campfire-open', url: link });
        try {
          await c.focus();
        } catch {
          /* already in front, or not allowed: the message still opens the screen */
        }
        return;
      }
      await self.clients.openWindow(new URL(link, scopeUrl).href);
    })(),
  );
});

/** The app's own store, opened the way the app opens it (lib/store.js), so a first open here creates it the same. */
function appDb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(APP_DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(APP_STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(new Error('blocked'));
  });
}

const idb = (r) =>
  new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

async function showDueReminders(now = Date.now()) {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return 0;
  const db = await appDb();
  try {
    const read = db.transaction(APP_STORE, 'readonly').objectStore(APP_STORE);
    const prefs = (await idb(read.get('prefs'))) || {};
    const n = prefs.notify || {};
    const on = n.on === true || (n.on === undefined && prefs.paymentNotifications === true);
    if (n.wakeUps !== true || !on) {
      // Not turned on (an earlier release asked for wake-ups by itself), or notifications are off: no more of them.
      if (self.registration.periodicSync) await self.registration.periodicSync.unregister(SYNC_TAG).catch(() => {});
      return 0;
    }
    const keys = (await idb(read.getAllKeys(IDBKeyRange.bound('w:', 'w:\uffff')))).filter((k) => typeof k === 'string' && k.endsWith(REMINDERS_SUFFIX));
    let shown = 0;
    for (const k of keys) {
      const list = (await idb(db.transaction(APP_STORE, 'readonly').objectStore(APP_STORE).get(k))) || [];
      const due = list.filter((r) => r && r.at <= now);
      if (!due.length) continue;
      for (const r of due) {
        const kindOn = !n.kinds || n.kinds[r.kind] !== false;
        if (!on || !kindOn) continue;
        await self.registration.showNotification(String(r.title).slice(0, 120), {
          body: String(r.body || '').slice(0, 240),
          tag: `campfire-${String(r.id).slice(0, 100)}`,
          icon: 'icons/icon-192.png',
          lang: 'en',
          data: { url: OPEN_LINK.test(r.url) ? r.url : '#open=home' },
        });
        shown++;
      }
      const keep = list.filter((r) => r && r.at > now);
      await idb(db.transaction(APP_STORE, 'readwrite').objectStore(APP_STORE).put(keep, k));
    }
    if (shown && self.navigator && typeof self.navigator.setAppBadge === 'function') self.navigator.setAppBadge(shown).catch(() => {});
    return shown;
  } finally {
    db.close();
  }
}

self.addEventListener('periodicsync', (event) => {
  if (event.tag !== SYNC_TAG) return;
  event.waitUntil(showDueReminders().catch(() => 0));
});
