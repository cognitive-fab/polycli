'use strict';
// polycli's own state: state.json (atomic write via temp file + rename) and an
// append-only events.jsonl.
//
// Saving (docs/design/plan-after-review.md, phases 0 and 1): the state is written compact,
// 150 ms after a change (the last state of a burst wins); `flush` writes at once, for quitting. A change that can wait (a timer ticking) is saved
// within a minute. Before the first save of a day the file on disk is copied to
// data/backups (14 kept), and a file that can't be read is kept aside, not overwritten.
const fs = require('fs');
const path = require('path');
const { paths } = require('./paths');

const STATE = () => path.join(paths.data, 'state.json');
const EVENTS = () => path.join(paths.data, 'events.jsonl');
const BACKUPS = () => path.join(paths.data, 'backups');
const SAVE_MS = 150;
const LAZY_MS = 60000;
const KEEP_BACKUPS = 14;
const EVENTS_MAX = 5 << 20;

const EMPTY = { version: 1, workstreams: [], sessions: [], shells: [], ui: { activeWorkstream: null } };
const day = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// What load() found, for a message at start: { recovered: <backup file>, corrupt: <file kept> }.
let loadInfo = {};
const stats = { saves: 0, saveMs: 0, saveBytes: 0, lastBytes: 0, lazy: 0 };

function backupFiles() {
  try { return fs.readdirSync(BACKUPS()).filter(f => /^state-.*\.json$/.test(f)).sort(); } catch { return []; }
}

function load() {
  loadInfo = {};
  let text = null;
  try { text = fs.readFileSync(STATE(), 'utf8'); } catch (e) {
    // Not there: a first start. There but not readable now (held by another program, no
    // permission): it is not ours to replace. Nothing is saved in this run.
    if (e.code !== 'ENOENT') { loadInfo.locked = e.code || String(e.message); text = undefined; }
  }
  const shape = s => ({ ...EMPTY, ...s, ui: { ...EMPTY.ui, ...(s.ui || {}) } });
  if (typeof text === 'string') {
    try {
      const s = JSON.parse(text);
      if (s && typeof s === 'object' && !Array.isArray(s)) return shape(s);
    } catch {}
    // Unreadable: keep it (the next save would overwrite it) and fall back to a backup.
    const kept = `${STATE()}.corrupt-${Date.now()}`;
    try { fs.renameSync(STATE(), kept); loadInfo.corrupt = kept; } catch (e) { loadInfo.locked = e.code || String(e.message); }
  }
  // No state file at all is a first start: empty. An unreadable one: the newest backup
  // that reads.
  if (text === null) return structuredClone(EMPTY);
  for (const f of backupFiles().reverse()) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(BACKUPS(), f), 'utf8'));
      if (s && typeof s === 'object' && !Array.isArray(s)) { loadInfo.recovered = f; return shape(s); }
    } catch {}
  }
  return structuredClone(EMPTY);
}

// The file on disk, as it is, before today's first save replaces it. `tag` names an extra
// copy (before a migration).
let backedUp = null;
function backup(tag) {
  const name = tag ? `state-${day()}-${tag}.json` : `state-${day()}.json`;
  if (!tag && backedUp === day()) return;
  try {
    if (!fs.existsSync(STATE())) return;   // nothing to keep yet (a first start)
    fs.mkdirSync(BACKUPS(), { recursive: true });
    const to = path.join(BACKUPS(), name);
    if (!fs.existsSync(to)) fs.copyFileSync(STATE(), to);
    if (!tag) backedUp = day();
    const all = backupFiles();
    for (const f of all.slice(0, Math.max(0, all.length - KEEP_BACKUPS))) fs.rmSync(path.join(BACKUPS(), f), { force: true });
  } catch {}
}

let timer = null, timerAt = 0;
let pending = null;
function save(state, { lazy = false } = {}) {
  pending = state;
  const at = Date.now() + (lazy ? LAZY_MS : SAVE_MS);
  if (lazy) stats.lazy++;
  if (timer && timerAt <= at) return;
  clearTimeout(timer);
  timerAt = at;
  timer = setTimeout(() => { try { flush(); } catch {} }, Math.max(0, at - Date.now()));
  timer.unref?.();
}
// The write is synchronous on purpose: with the history out of the file it takes a few
// milliseconds, and a write still in flight when the app exits could hang the exit.
function flush() {
  if (timer) { clearTimeout(timer); timer = null; }
  if (!pending) return;
  if (loadInfo.locked) { pending = null; return; }   // see load: the file was never read
  const state = pending;
  pending = null;
  backup();
  const t = process.hrtime.bigint();
  const text = JSON.stringify(state);
  const tmp = STATE() + '.tmp';
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, STATE());
  } catch (e) {
    // Not written (the file is held by another program, the disk is full): it is still
    // owed, to the next save or to the flush on quit.
    pending = pending || state;
    stats.failed = (stats.failed || 0) + 1;
    throw e;
  }
  stats.saves++;
  stats.lastBytes = text.length;
  stats.saveBytes += text.length;
  stats.saveMs += Number(process.hrtime.bigint() - t) / 1e6;
}
// For tests: write what is waiting, now.
async function settled() { flush(); }

// events.jsonl: a file over 5 MB starts again at launch (one older generation is kept).
let rotated = false;
function event(kind, data) {
  try {
    if (!rotated) {
      rotated = true;
      const st = fs.statSync(EVENTS(), { throwIfNoEntry: false });
      if (st && st.size > EVENTS_MAX) fs.renameSync(EVENTS(), EVENTS().replace(/\.jsonl$/, '.1.jsonl'));
    }
    fs.appendFileSync(EVENTS(), JSON.stringify({ ts: new Date().toISOString(), kind, ...data }) + '\n');
  } catch {}
}

module.exports = { load, save, flush, settled, backup, event, stats, info: () => loadInfo, KEEP_BACKUPS };
