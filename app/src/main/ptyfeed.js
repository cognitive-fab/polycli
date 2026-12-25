'use strict';
// Terminal output on its way to the window (docs/design/plan-after-review.md 2.5).
//
// Only the terminals the window has mounted get their output: a terminal subscribes when
// it asks for its scrollback, and what it missed before is in that scrollback. Output is
// sent in frames of 8 ms, one message per terminal, instead of one message per chunk
// (a busy Claude pane writes hundreds of small chunks a second).
const FRAME_MS = 8;

class PtyFeed {
  // send(term, data): to the window.
  constructor(send, { frameMs = FRAME_MS } = {}) {
    this.send = send;
    this.frameMs = frameMs;
    this.subscribed = new Set();
    this.pending = new Map();   // term → [chunks]
    this.timer = null;
    this.stats = { chunks: 0, messages: 0, skipped: 0 };
  }
  // The window mounted `term` and is about to get its scrollback: output from now on is its.
  subscribe(term) { this.subscribed.add(term); this.pending.delete(term); }
  unsubscribe(term) { this.subscribed.delete(term); this.pending.delete(term); }
  data(term, data) {
    this.stats.chunks++;
    if (!this.subscribed.has(term)) { this.stats.skipped++; return; }
    const list = this.pending.get(term);
    if (list) list.push(data); else this.pending.set(term, [data]);
    if (!this.timer) this.timer = setTimeout(() => this.flush(), this.frameMs);
  }
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    const pending = this.pending;
    this.pending = new Map();
    // A send that fails (the window is going away) must not cost the other terminals their frame.
    for (const [term, list] of pending) { this.stats.messages++; try { this.send(term, list.length === 1 ? list[0] : list.join('')); } catch {} }
  }
}

module.exports = { PtyFeed, FRAME_MS };
