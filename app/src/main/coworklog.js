'use strict';
// The Cowork history kept out of state.json (docs/design/plan-after-review.md 1.1): the
// prompts Cowork sent with their responses, and the messages sessions sent back. They
// were three quarters of state.json, which is rewritten on every change of anything;
// here each is written only when it changes itself.
//
//   data/cowork-turns.json   data/cowork-inbox.json
//
// A file is written whole (temp file + rename), one write at a time, the last content wins.
const fs = require('fs');
const path = require('path');
const { paths } = require('./paths');

const file = name => path.join(paths.data, `cowork-${name}.json`);
const SAVE_MS = 400;

class Log {
  constructor(name) {
    this.name = name;
    this.written = null;    // the text on disk, as far as this process knows
    this.timer = null;
    this.writing = null;
    this.get = null;        // () => the array to save
  }
  // → the saved array, or null when there is no file yet (first run after the move).
  load() {
    let text;
    try { text = fs.readFileSync(file(this.name), 'utf8'); } catch { return null; }
    try {
      const v = JSON.parse(text);
      if (Array.isArray(v)) { this.written = text; return v; }
    } catch {}
    // Unreadable: kept aside; the history starts empty (it is a log, not settings).
    try { fs.renameSync(file(this.name), `${file(this.name)}.corrupt-${Date.now()}`); } catch {}
    return [];
  }
  // Called after any Cowork change: writes only if the content differs from the file.
  soon() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.write().catch(() => {}); }, SAVE_MS);
    this.timer.unref?.();
  }
  async write() {
    if (this.writing) await this.writing.catch(() => {});
    const text = JSON.stringify(this.get());
    if (text === this.written) return;
    const tmp = file(this.name) + '.tmp';
    this.writing = fs.promises.writeFile(tmp, text).then(() => fs.promises.rename(tmp, file(this.name)));
    try { await this.writing; this.written = text; } finally { this.writing = null; }
  }
  // At once (quitting, and right after the move out of state.json).
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    const text = JSON.stringify(this.get());
    if (text === this.written) return;
    const tmp = file(this.name) + '.flush.tmp';
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file(this.name));
    this.written = text;
  }
  async settled() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; await this.write(); }
    if (this.writing) await this.writing.catch(() => {});
  }
}

module.exports = { Log, file };
