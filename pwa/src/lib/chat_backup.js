// Chats in a file, to move them to another device or another wallet (Settings -> Backup, Messages -> ⋯).
//
// Chats are kept only on the device that read them (lib/chat_vault.js), sealed under that wallet's database
// password. A new device (same 12 words) or a new wallet starts with none: this file carries them over.
//
// The file is a password envelope (lib/envelope.js sealWithPassword: PBKDF2-SHA256, at least 600,000
// rounds, then AES-256-GCM, the file's own fields bound as additional data). Nothing about the chats is in
// the clear: not the text, not who they are with, not how many. The password is the person's choice, asked
// twice, with the same strength rule as a wallet password; without it the file is noise.
//
// What goes in: every conversation (the other person's key, the name and display name last seen, the
// messages) and who is blocked. What does not: where this device's reading stopped, the ids already had, the
// address messages arrive at. Those belong to the device, and a new device makes its own.
//
// Bringing a file in never removes or changes anything: messages are added by id (one already here stays as it
// is), a blocked key stays blocked, and the device's own state is untouched. Imported messages count as read
// and get no delivery note: they were answered (or not) on the device they came from.
//
// i18n-ignore-file: errors carry codes; the screens word them
import { sealWithPassword, openWithPassword, EnvelopeError } from './envelope.js';
import { cleanMsg, MESSAGES_MAX, CONVERSATIONS_MAX, BLOCKED_MAX } from './chat_vault.js';
import { isKey, BODY_MAX_CHARS } from './chat_proto.js';

export const CHATS_FILE_FORMAT = 'beam-pwa-chats';
export const CHATS_FILE_VERSION = 1;
// The envelope's "wallet id" field: a label, so a chats file can be brought into any wallet.
const LABEL = 'beam-pwa-chats';
// 500 chats of 1,000 messages of up to 4,000 characters is about 2 GB; no real history comes near it, and a
// file this big would hang the page. Refused before anything is read.
export const CHATS_FILE_MAX_BYTES = 64 * 1024 * 1024;
const NAME_RE = /^[a-z][a-z0-9_]{2,31}$/;

export class ChatBackupError extends Error {
  constructor(code, detail = '') {
    super(detail || code);
    this.code = code; // tooBig | notChats | newer | wrongPassword | damaged | empty
  }
}

/** Everything a chats file carries, read from the vault: {v, convs: [{pk, name, display, msgs}], blocked}. */
export async function exportChats(vault) {
  const idx = await vault.index();
  const convs = [];
  for (const [pk, c] of Object.entries(idx.convs)) {
    const msgs = await vault.messages(pk);
    if (!msgs.length) continue;
    convs.push({ pk, name: c.name || null, display: c.display || '', msgs });
  }
  return { v: CHATS_FILE_VERSION, convs, blocked: { ...idx.blocked } };
}

/** The file's text: the chats sealed under `password`. */
export async function sealChats(data, password) {
  const envelope = await sealWithPassword(JSON.stringify(data), password, LABEL);
  return JSON.stringify({ format: CHATS_FILE_FORMAT, v: CHATS_FILE_VERSION, envelope });
}

/** Is this a chats file at all (before any password is asked)? Returns the parsed outer object. */
export function readChatsFile(text, size = text.length) {
  if (size > CHATS_FILE_MAX_BYTES) throw new ChatBackupError('tooBig');
  let outer;
  try {
    outer = JSON.parse(text);
  } catch {
    throw new ChatBackupError('notChats');
  }
  if (!outer || typeof outer !== 'object' || outer.format !== CHATS_FILE_FORMAT) throw new ChatBackupError('notChats');
  if (outer.v !== CHATS_FILE_VERSION) throw new ChatBackupError(Number.isSafeInteger(outer.v) && outer.v > CHATS_FILE_VERSION ? 'newer' : 'notChats');
  if (!outer.envelope || typeof outer.envelope !== 'object' || outer.envelope.walletId !== LABEL) throw new ChatBackupError('notChats');
  return outer;
}

/** Opens a chats file with its password. Resolves with {data, summary: {chats, messages}}. */
export async function openChats(outer, password) {
  let text;
  try {
    text = await openWithPassword(outer.envelope, password);
  } catch (e) {
    if (e instanceof EnvelopeError && e.code === 'wrong_secret') throw new ChatBackupError('wrongPassword');
    throw new ChatBackupError('damaged', String((e && e.code) || e));
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ChatBackupError('damaged', 'json');
  }
  const data = cleanChats(raw);
  const messages = data.convs.reduce((n, c) => n + c.msgs.length, 0);
  if (!data.convs.length) throw new ChatBackupError('empty');
  return { data, summary: { chats: data.convs.length, messages } };
}

/** Only well-formed entries, within the vault's limits. The file was sealed, but it may come from anywhere. */
export function cleanChats(raw) {
  if (!raw || typeof raw !== 'object' || raw.v !== CHATS_FILE_VERSION || !Array.isArray(raw.convs)) throw new ChatBackupError('damaged', 'shape');
  const seen = new Set();
  const convs = [];
  for (const c of raw.convs.slice(0, CONVERSATIONS_MAX)) {
    if (!c || typeof c !== 'object' || !isKey(c.pk) || seen.has(c.pk) || !Array.isArray(c.msgs)) continue;
    seen.add(c.pk);
    const ids = new Set();
    const msgs = [];
    for (const m of c.msgs.slice(-MESSAGES_MAX)) {
      const x = cleanMsg(m);
      if (!x || [...x.body].length > BODY_MAX_CHARS || ids.has(`${x.dir}:${x.id}`)) continue;
      ids.add(`${x.dir}:${x.id}`);
      // what was sending or had failed there is shown as it was; it is not sent from here
      msgs.push(x);
    }
    if (!msgs.length) continue;
    convs.push({ pk: c.pk, name: typeof c.name === 'string' && NAME_RE.test(c.name) ? c.name : null, display: typeof c.display === 'string' ? c.display.slice(0, 64) : '', msgs });
  }
  const blocked = {};
  if (raw.blocked && typeof raw.blocked === 'object') {
    for (const [k, v] of Object.entries(raw.blocked).slice(0, BLOCKED_MAX)) if (isKey(k) && Number.isSafeInteger(v)) blocked[k] = v;
  }
  return { v: CHATS_FILE_VERSION, convs, blocked };
}

/**
 * Adds the file's chats to the vault. Nothing here is removed or changed: a message already here (same
 * direction and id) stays as it is. Resolves with {chats, messages}: the conversations that got anything new,
 * and how many messages were added.
 */
export async function mergeChats(vault, data, now = Date.now()) {
  return vault.change(async (tx) => {
    let chats = 0;
    let added = 0;
    for (const c of data.convs) {
      const conv = await tx.conv(c.pk);
      const have = new Set(conv.msgs.map((m) => `${m.dir}:${m.id}`));
      const fresh = c.msgs.filter((m) => !have.has(`${m.dir}:${m.id}`));
      if (!fresh.length) continue;
      // Imported messages are read, answered where they came from, and known (a copy arriving again is not new).
      for (const m of fresh) {
        if (m.dir === 'in') {
          m.acked = true;
          tx.see(c.pk, m.id, m.ts);
        } else if (m.state === 'sending') {
          m.state = 'failed';
        }
      }
      // One history, oldest first; for the same time, what was here first stays first.
      conv.msgs = [...conv.msgs.map((m, i) => [m, 0, i]), ...fresh.map((m, i) => [m, 1, i])]
        .sort((a, b) => a[0].ts - b[0].ts || a[1] - b[1] || a[2] - b[2])
        .map(([m]) => m);
      if (conv.msgs.length > MESSAGES_MAX) conv.msgs.splice(0, conv.msgs.length - MESSAGES_MAX);
      const last = conv.msgs[conv.msgs.length - 1];
      const cur = tx.index.convs[c.pk];
      tx.index.convs[c.pk] = {
        name: (cur && cur.name) || c.name,
        display: (cur && cur.display) || c.display,
        lastTs: last.ts,
        lastText: last.body.slice(0, 200),
        lastDir: last.dir,
        unread: cur ? cur.unread : 0,
      };
      chats++;
      added += fresh.length;
    }
    for (const [k, v] of Object.entries(data.blocked)) if (!tx.index.blocked[k] && Object.keys(tx.index.blocked).length < BLOCKED_MAX) tx.index.blocked[k] = v;
    return { chats, messages: added };
  }, now);
}

/** The file's name: the date it was made, nothing about whose chats they are. */
export function chatsFileName(now = Date.now()) {
  const d = new Date(now);
  const p = (n) => String(n).padStart(2, '0');
  return `beam-pwa-chats-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.json`;
}
