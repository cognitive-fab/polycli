'use strict';
// Topics and saved searches of the Cowork artifacts (docs/design/coawork-artifacts.md).
// A workstream is a place; a topic is a subject that cuts across places. Names are
// unique ignoring case and surrounding space, and shown as first written. The functions
// work on state.cowork (`c`): { artifacts: [{ topics: [] }], topics: [{ name, createdAt }],
// savedSearches: [{ id, name, query, createdAt }] }.

const MAX_NAME = 40;
const MAX_PER_ARTIFACT = 10;
const MAX_SAVED = 50;
const key = s => s.toLowerCase();

function normTopic(v) {
  if (typeof v !== 'string') throw new Error('A topic must be text');
  const n = v.replace(/\s+/g, ' ').trim();
  if (!n) throw new Error('A topic name cannot be empty');
  if (n.length > MAX_NAME) throw new Error(`A topic name is at most ${MAX_NAME} characters ("${n.slice(0, 20)}…")`);
  return n;
}

// Old state: artifacts get topics: [], and the lists exist.
function ensure(c) {
  c.topics = Array.isArray(c.topics) ? c.topics : [];
  c.savedSearches = Array.isArray(c.savedSearches) ? c.savedSearches : [];
  for (const a of c.artifacts || []) if (!Array.isArray(a.topics)) a.topics = [];
}

const find = (c, name) => { const k = key(normTopic(name)); return c.topics.find(t => key(t.name) === k) || null; };

// The names of an artifact's topics: checked, without repeats, written as the list has
// them (a name that is not in the list yet keeps the way it was written). Nothing is
// changed: `add` puts the new ones in the list once the artifact is accepted.
function resolve(c, list) {
  if (!Array.isArray(list)) throw new Error('topics must be a list of names');
  const out = [];
  for (const v of list) {
    const n = normTopic(v);
    if (!out.some(x => key(x) === key(n))) out.push(c.topics.find(t => key(t.name) === key(n))?.name || n);
  }
  if (out.length > MAX_PER_ARTIFACT) throw new Error(`At most ${MAX_PER_ARTIFACT} topics per artifact (propose 3 or fewer)`);
  return out;
}

function add(c, names, at) {
  for (const n of names) if (!c.topics.some(t => key(t.name) === key(n))) c.topics.push({ name: n, createdAt: at });
}

const same = (a, b) => a.length === b.length && a.every(x => b.some(y => key(x) === key(y)));

function rename(c, from, to) {
  const t = find(c, from);
  if (!t) throw new Error(`No topic "${from}"`);
  const n = normTopic(to);
  const other = find(c, n);
  if (other && other !== t) throw new Error(`A topic "${other.name}" exists already: merge "${t.name}" into it instead`);
  const old = t.name;
  t.name = n;
  for (const a of c.artifacts) a.topics = a.topics.map(x => (key(x) === key(old) ? n : x));
  return { name: n, artifacts: c.artifacts.filter(a => a.topics.includes(n)).length };
}

// A into B: every artifact of A is in B, and A is gone (near-duplicates such as
// "pyramid" and "pyramids").
function merge(c, from, into) {
  const a = find(c, from), b = find(c, into);
  if (!a) throw new Error(`No topic "${from}"`);
  if (!b) throw new Error(`No topic "${into}"`);
  if (a === b) throw new Error('Pick two different topics');
  for (const art of c.artifacts) {
    if (!art.topics.some(x => key(x) === key(a.name))) continue;
    const rest = art.topics.filter(x => key(x) !== key(a.name));
    art.topics = rest.some(x => key(x) === key(b.name)) ? rest : [...rest, b.name];
  }
  c.topics = c.topics.filter(t => t !== a);
  return { name: b.name, artifacts: c.artifacts.filter(x => x.topics.includes(b.name)).length };
}

function remove(c, name) {
  const t = find(c, name);
  if (!t) throw new Error(`No topic "${name}"`);
  for (const a of c.artifacts) a.topics = a.topics.filter(x => key(x) !== key(t.name));
  c.topics = c.topics.filter(x => x !== t);
  return { name: t.name };
}

// Every topic with the number of artifacts that have it, most used first.
function counts(c) {
  const n = new Map();
  for (const a of c.artifacts) for (const x of a.topics || []) n.set(key(x), (n.get(key(x)) || 0) + 1);
  return c.topics.map(t => ({ name: t.name, count: n.get(key(t.name)) || 0, createdAt: t.createdAt }))
    .sort((x, y) => y.count - x.count || x.name.localeCompare(y.name));
}

// Same name (ignoring case) replaces the query of the saved search.
function saveSearch(c, { name, query }, id, at) {
  const nm = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : '';
  const q = typeof query === 'string' ? query.trim() : '';
  if (!nm) throw new Error('A saved search needs a name');
  if (nm.length > 60) throw new Error('A saved search name is at most 60 characters');
  if (!q) throw new Error('There is nothing to save: the search is empty');
  if (q.length > 500) throw new Error('A search is at most 500 characters');
  const old = c.savedSearches.find(s => key(s.name) === key(nm));
  if (old) { old.query = q; old.name = nm; return old; }
  if (c.savedSearches.length >= MAX_SAVED) throw new Error(`At most ${MAX_SAVED} saved searches; delete one first`);
  const s = { id, name: nm, query: q, createdAt: at };
  c.savedSearches.push(s);
  return s;
}

function deleteSearch(c, id) {
  const i = c.savedSearches.findIndex(s => s.id === id);
  if (i < 0) throw new Error('No such saved search');
  c.savedSearches.splice(i, 1);
}

module.exports = { MAX_NAME, MAX_PER_ARTIFACT, normTopic, ensure, find, resolve, add, same, rename, merge, remove, counts, saveSearch, deleteSearch };
