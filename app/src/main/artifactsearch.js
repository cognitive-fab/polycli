'use strict';
// The search syntax of artifacts (docs/design/coawork-artifacts.md), one parser for the
// Artifacts view, the command palette (?) and the Cowork bridge.
//
//   pyramid ramp            free text: every word must be in the title or description
//   "declared worlds"       a quoted phrase is one word
//   topic:JEPA              the artifact has this topic; repeat it and it needs all of them
//   kind:design             its kind is this one (repeat: any of them)
//   ws:polywork             it is in this workstream (repeat: any of them)
//   since:2026-11-01        newer than this date; since:7d, since:30d: the last days
//
// Values with spaces are quoted: topic:"declared worlds". An operator that isn't one of
// these four, or one without a value or with a date that isn't one, is free text.

const OPS = new Set(['topic', 'kind', 'ws', 'since']);
const DAY = 864e5;

// → [{ op: 'topic' | …, value, raw }]; `op` is null for free text.
function tokenize(q) {
  const s = String(q ?? '');
  const out = [];
  let i = 0;
  const quoted = () => {   // at the opening quote → its text; stops after the closing quote
    let v = '';
    i++;
    while (i < s.length && s[i] !== '"') { if (s[i] === '\\' && i + 1 < s.length && (s[i + 1] === '"' || s[i + 1] === '\\')) i++; v += s[i++]; }
    if (s[i] === '"') i++;
    return v;
  };
  while (i < s.length) {
    if (/\s/.test(s[i])) { i++; continue; }
    const start = i;
    const m = /^([A-Za-z]+):/.exec(s.slice(i, i + 12));
    if (m && OPS.has(m[1].toLowerCase()) && i + m[0].length < s.length && !/\s/.test(s[i + m[0].length])) {
      const op = m[1].toLowerCase();
      i += m[0].length;
      let value;
      if (s[i] === '"') value = quoted();
      else { const e = /\s/.exec(s.slice(i)); const end = e ? i + e.index : s.length; value = s.slice(i, end); i = end; }
      out.push({ op, value: value.trim(), raw: s.slice(start, i) });
    } else if (s[i] === '"') {
      const value = quoted();
      out.push({ op: null, value, raw: s.slice(start, i) });
    } else {
      const e = /\s/.exec(s.slice(i)); const end = e ? i + e.index : s.length;
      out.push({ op: null, value: s.slice(i, end), raw: s.slice(i, end) });
      i = end;
    }
  }
  return out;
}

function sinceMs(v, now) {
  const d = /^(\d{1,4})d$/i.exec(v);
  if (d) return now - Number(d[1]) * DAY;
  if (!/^\d{4}-\d{2}-\d{2}([T ].*)?$/.test(v)) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

// → { terms, topics, kinds, ws, since } (all lower case; since in ms or null). `hasOps`
// tells that something other than free text was asked.
function parse(q, now = Date.now()) {
  const p = { terms: [], topics: [], kinds: [], ws: [], since: null, hasOps: false };
  for (const t of tokenize(q)) {
    const v = t.value.toLowerCase();
    if (t.op === 'since') {
      const ms = sinceMs(t.value, now);
      if (ms === null) { p.terms.push(t.raw.toLowerCase()); continue; }
      p.since = ms; p.hasOps = true;
    } else if (t.op) {
      if (!v) { p.terms.push(t.raw.toLowerCase()); continue; }
      p[{ topic: 'topics', kind: 'kinds', ws: 'ws' }[t.op]].push(v);
      p.hasOps = true;
    } else if (v) p.terms.push(v);
  }
  return p;
}

// item: { title, description, kind, topics, workstream, at }
function matches(p, item) {
  const topics = (item.topics || []).map(x => x.toLowerCase());
  if (!p.topics.every(t => topics.includes(t))) return false;
  if (p.kinds.length && !p.kinds.includes(String(item.kind || '').toLowerCase())) return false;
  if (p.ws.length && !p.ws.includes(String(item.workstream || '').toLowerCase())) return false;
  if (p.since !== null && !((item.at || 0) >= p.since)) return false;
  if (!p.terms.length) return true;
  const hay = `${item.title || ''} ${item.description || ''}`.toLowerCase();
  return p.terms.every(t => hay.includes(t));
}

const quote = v => (/[\s"\\]/.test(v) || !v ? `"${String(v).replace(/(["\\])/g, '\\$1')}"` : v);

// The query with `op:value` added, or removed when it is there already: the chips and
// the side filters of the view and typing are the same thing. since: holds one value:
// a new one replaces the old.
function toggle(q, op, value) {
  const want = String(value).trim().toLowerCase();
  const toks = tokenize(q);
  const has = toks.some(t => t.op === op && t.value.toLowerCase() === want);
  const kept = toks.filter(t => !(t.op === op && (has ? t.value.toLowerCase() === want : op === 'since')));
  if (has) return kept.map(t => t.raw).join(' ');
  return [...kept.map(t => t.raw), `${op}:${quote(String(value).trim())}`].join(' ');
}
const toggleTopic = (q, name) => toggle(q, 'topic', name);

// The operators a query uses, for the view to show which filters are on.
const operators = q => tokenize(q).filter(t => t.op && t.value).map(t => ({ op: t.op, value: t.value }));

module.exports = { tokenize, parse, matches, toggle, toggleTopic, operators, quote, sinceMs };
