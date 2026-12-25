// The state file: compact asynchronous saves (the last state wins), lazy saves, flush on
// quit, daily backups (14 kept), and an unreadable file kept aside with a backup loaded.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.POLYCLI_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'polycli-store-'));
const { paths, ensureDirs } = require('../paths');
ensureDirs();
const store = require('../store');
const FILE = path.join(paths.data, 'state.json');
const BACKUPS = path.join(paths.data, 'backups');
const read = () => fs.readFileSync(FILE, 'utf8');

test('no state file is a first start: empty, nothing reported', () => {
  const s = store.load();
  assert.deepEqual(s.workstreams, []);
  assert.deepEqual(store.info(), {});
});

test('saves are compact, and the last state of a burst is the one written', async () => {
  store.save({ n: 1 });
  store.save({ n: 2 });
  store.save({ n: 3, list: [1, 2] });
  assert.equal(fs.existsSync(FILE), false, 'not written on each call');
  await store.settled();
  assert.equal(read(), '{"n":3,"list":[1,2]}');
  assert.equal(fs.existsSync(FILE + '.tmp'), false);
});

test('a lazy save waits; flush writes it at once', async () => {
  await store.settled();
  const before = store.stats.saves;
  store.save({ n: 4 }, { lazy: true });
  await new Promise(r => setTimeout(r, 400));
  assert.equal(JSON.parse(read()).n, 3, 'not written after the usual delay');
  assert.equal(store.stats.saves, before);
  store.flush();
  assert.equal(JSON.parse(read()).n, 4);
});

test('a lazy save does not hold back a normal one', async () => {
  store.save({ n: 5 }, { lazy: true });
  store.save({ n: 6 });
  await new Promise(r => setTimeout(r, 500));
  assert.equal(JSON.parse(read()).n, 6);
  await store.settled();
});

test('the file on disk is copied once a day before it is replaced', async () => {
  const today = fs.readdirSync(BACKUPS).filter(f => /^state-\d{4}-\d\d-\d\d\.json$/.test(f));
  assert.equal(today.length, 1);
  // The copy is of what was on disk before today's first replacing save.
  assert.equal(JSON.parse(fs.readFileSync(path.join(BACKUPS, today[0]), 'utf8')).n, 3);
});

test('14 backups are kept; a tagged copy is made on request', () => {
  for (let d = 1; d <= 20; d++) fs.writeFileSync(path.join(BACKUPS, `state-2026-01-${String(d).padStart(2, '0')}.json`), '{}');
  store.backup('before-migration');
  const all = fs.readdirSync(BACKUPS).sort();
  assert.equal(all.length, store.KEEP_BACKUPS);
  assert.ok(all.some(f => /before-migration/.test(f)));
  assert.ok(!all.includes('state-2026-01-01.json'), 'the oldest went');
});

test('an unreadable state file is kept aside and the newest readable backup is loaded', () => {
  for (const f of fs.readdirSync(BACKUPS)) fs.rmSync(path.join(BACKUPS, f));
  fs.writeFileSync(path.join(BACKUPS, 'state-2026-12-01.json'), JSON.stringify({ workstreams: [{ id: 'old' }] }));
  fs.writeFileSync(path.join(BACKUPS, 'state-2026-12-02.json'), JSON.stringify({ workstreams: [{ id: 'new' }] }));
  fs.writeFileSync(path.join(BACKUPS, 'state-2026-12-03.json'), '{"workstreams": [');   // unreadable too
  fs.writeFileSync(FILE, '{"workstreams": [{"id": "x"');
  const s = store.load();
  assert.equal(s.workstreams[0].id, 'new');
  assert.equal(s.ui.activeWorkstream, null, 'the shape is completed');
  const info = store.info();
  assert.equal(info.recovered, 'state-2026-12-02.json');
  assert.ok(fs.existsSync(info.corrupt));
  assert.equal(fs.readFileSync(info.corrupt, 'utf8'), '{"workstreams": [{"id": "x"');
  assert.equal(fs.existsSync(FILE), false, 'the bad file is not left to be overwritten');
});

test('an unreadable file and no backup: empty, and the file is still kept', () => {
  for (const f of fs.readdirSync(BACKUPS)) fs.rmSync(path.join(BACKUPS, f));
  fs.writeFileSync(FILE, '');
  const s = store.load();
  assert.deepEqual(s.workstreams, []);
  assert.ok(store.info().corrupt);
  assert.equal(store.info().recovered, undefined);
});

test('a state file that is there but cannot be read is left alone: nothing is saved in that run', async () => {
  await store.settled();
  fs.writeFileSync(FILE, '{"workstreams":[{"id":"w9"}]}');
  const read = fs.readFileSync;
  fs.readFileSync = (p, ...a) => { if (String(p) === FILE) { const e = new Error('busy'); e.code = 'EBUSY'; throw e; } return read(p, ...a); };
  let s;
  try { s = store.load(); } finally { fs.readFileSync = read; }
  assert.equal(store.info().locked, 'EBUSY');
  assert.equal(store.info().corrupt, undefined, 'not renamed: it may be perfectly good');
  assert.ok(Array.isArray(s.workstreams));
  store.save({ workstreams: [] });
  store.flush();
  assert.equal(fs.readFileSync(FILE, 'utf8'), '{"workstreams":[{"id":"w9"}]}');
  assert.deepEqual(store.load().workstreams, [{ id: 'w9' }], 'the next start reads it');
  assert.equal(store.info().locked, undefined);
});
