// The Cowork bridge: resolving a session by name (open beats closed, two open are
// ambiguous) and the artifact registry (dedupe, batch, dates kept, per-workstream cap).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.POLYCLI_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'polycli-cowork-'));
require('../paths').ensureDirs();
const { Manager } = require('../sessions');
const { Cowork } = require('../cowork');
const { after } = require('node:test');
const made = [];
after(() => made.forEach(c => c.dispose()));   // its 1 s timer would keep the test process alive
const pty = { isLive: () => false, on() {}, off() {}, spawn() {}, write() {}, resize() {}, scrollback: () => '', pos: () => 0, since: () => '', kill() {}, dispose() {} };

function setup() {
  const m = new Manager(pty);
  m.state.workstreams = [
    { id: 'w1', name: 'alpha', folder: os.tmpdir() },
    { id: 'w2', name: 'Beta', folder: os.tmpdir() },
    { id: 'w3', name: 'old', folder: os.tmpdir(), archived: true },
  ];
  const sess = (id, name, over = {}) => ({ id, workstreamId: 'w1', name, role: name.split(' · ')[1] || name, cwd: os.tmpdir(), open: true, state: 'idle', ...over });
  m.state.sessions = [];
  const c = new Cowork(m);
  made.push(c);
  const l = { id: 'L1', workstreamId: 'w1', state: 'active', sessions: [], tokenHash: 'x', title: 'task' };
  c.c.links.push(l);
  c.activeLink = () => l;   // the token check is not what is tested here
  return { m, c, l, sess };
}

test('an open session beats a closed one of the same name', () => {
  const { m, c, l, sess } = setup();
  m.state.sessions.push(sess('s1', 'polyCLI · main', { open: false, state: 'closed' }), sess('s2', 'polyCLI · main'));
  assert.equal(c.sessionFor(l, 'polyCLI · main').id, 's2');
  assert.equal(c.sessionFor(l, 'main').id, 's2', 'by role too');
  assert.equal(c.sessionFor(l, 's1').id, 's1', 'an id is exact, closed or not');
});

test('two open sessions with one name are ambiguous, and the error lists them', () => {
  const { m, c, l, sess } = setup();
  m.state.sessions.push(sess('s1', 'polyCLI · main'), sess('s2', 'polyCLI · main'), sess('s3', 'polyCLI · main', { open: false, state: 'closed' }));
  assert.throws(() => c.sessionFor(l, 'polyCLI · main'), e => /ambiguous/.test(e.message) && /s1/.test(e.message) && /s2/.test(e.message) && !/s3/.test(e.message) && /folder/.test(e.message));
  assert.equal(c.sessionFor(l, 's2').id, 's2');
});

test('only closed sessions match: the closed one is returned and send says it is closed', async () => {
  const { m, c, l, sess } = setup();
  m.state.sessions.push(sess('s1', 'polyCLI · main', { open: false, state: 'closed' }));
  assert.equal(c.sessionFor(l, 'main').id, 's1');
  await assert.rejects(() => c.opSend({ link: 'x', session: 'main', client_ref: 'r1', text: 'hi' }), /is closed/);
  assert.throws(() => c.sessionFor(l, 'nope'), /No session/);
});

test('send and status resolve through the same rule (read goes by turn id)', async () => {
  const { m, c, sess } = setup();
  m.state.sessions.push(sess('s1', 'polyCLI · main'), sess('s2', 'polyCLI · main'));
  assert.throws(() => c.opStatus({ link: 'x', session: 'main' }), /ambiguous/);
  await assert.rejects(() => c.opSend({ link: 'x', session: 'main', client_ref: 'r', text: 'hi' }), /ambiguous/);
});

const reg = (c, items) => c.opArtifacts({ link: 'x', items });

test('the same url, or the same normalized path, is one artifact; a repeat updates and keeps the date', () => {
  const { c } = setup();
  const r1 = reg(c, [{ title: 'Plan', kind: 'document', url: 'https://claude.ai/artifact/abc', at: '2026-01-02T10:00:00Z' }, { title: 'Notes', path: 'C:\\Work\\notes.md' }]);
  assert.deepEqual([r1.added, r1.updated, r1.duplicate], [2, 0, 0]);
  const first = c.c.artifacts.find(a => a.title === 'Plan');
  assert.equal(first.at, Date.parse('2026-01-02T10:00:00Z'), 'at kept from the item');
  const r2 = reg(c, [
    { title: 'Plan v2', kind: 'slides', url: 'https://claude.ai/artifact/abc/', description: 'new', at: '2026-06-01T00:00:00Z' },
    { title: 'Notes', path: 'c:/work/NOTES.md' },
  ]);
  assert.deepEqual(r2.results.map(x => x.status), ['updated', 'duplicate']);
  assert.equal(c.c.artifacts.length, 2);
  assert.equal(first.title, 'Plan v2');
  assert.equal(first.kind, 'slides');
  assert.equal(first.description, 'new');
  assert.equal(first.at, Date.parse('2026-01-02T10:00:00Z'), 'the original at survives a repeat');
  assert.equal(r2.results[0].id, first.id);
});

test('without a url or path, the same title and kind is one artifact', () => {
  const { c } = setup();
  assert.equal(reg(c, [{ title: 'Idea', kind: 'note' }]).added, 1);
  assert.equal(reg(c, [{ title: 'Idea', kind: 'note' }]).duplicate, 1);
  assert.equal(reg(c, [{ title: 'idea', kind: 'Note' }]).updated, 1, 'same key, new spelling: updated');
  assert.equal(c.c.artifacts.length, 1);
  assert.equal(reg(c, [{ title: 'Idea', kind: 'other' }]).added, 1);
});

test('the same url in another workstream is another artifact; items can be filed under other workstreams', () => {
  const { c } = setup();
  const r = reg(c, [
    { title: 'A', url: 'https://x.test/a' },
    { title: 'A', url: 'https://x.test/a', workstream: 'beta' },
    { title: 'B', url: 'https://x.test/b', workstream: 'nope' },
    { title: 'C', url: 'https://x.test/c', workstream: 'old' },
    { title: 'D', url: 'http://insecure.test/d' },
    { title: 'E', url: 'https://x.test/e', at: 'yesterday' },
    { title: 'F', url: 'https://x.test/f' },
  ]);
  assert.deepEqual(r.results.map(x => x.status), ['added', 'added', 'error', 'error', 'error', 'error', 'added']);
  assert.match(r.results[2].error, /Unknown workstream/);
  assert.match(r.results[3].error, /Unknown workstream/, 'an archived workstream is not a target');
  assert.deepEqual([r.added, r.errors], [3, 4]);
  assert.deepEqual(c.c.artifacts.map(a => a.workstreamId), ['w1', 'w2', 'w1']);
});

test('the single op dedupes too, and never files under another workstream', () => {
  const { c } = setup();
  const a = c.opArtifact({ link: 'x', title: 'T', url: 'https://x.test/t', workstream: 'beta' });
  assert.equal(a.status, 'added');
  assert.equal(a.workstream, 'alpha');
  assert.equal(c.opArtifact({ link: 'x', title: 'T', url: 'https://x.test/t' }).status, 'duplicate');
  assert.throws(() => c.opArtifact({ link: 'x', title: 'T' }), /url or a path/);
});

test('the cap is per workstream and refuses a new item instead of dropping an old one', () => {
  const { c } = setup();
  for (let i = 0; i < 5000; i++) c.c.artifacts.push({ id: 'a' + i, workstreamId: 'w1', title: 't' + i, kind: 'document', url: 'https://x.test/' + i, path: null, description: null, at: 1 });
  const r = reg(c, [{ title: 'one more', url: 'https://x.test/new' }, { title: 't7 renamed', url: 'https://x.test/7' }, { title: 'other ws', url: 'https://x.test/new', workstream: 'Beta' }]);
  assert.deepEqual(r.results.map(x => x.status), ['error', 'updated', 'added']);
  assert.match(r.results[0].error, /5000/);
  assert.equal(c.c.artifacts.filter(a => a.workstreamId === 'w1').length, 5000);
  assert.equal(c.c.artifacts.find(a => a.id === 'a0').title, 't0', 'nothing was dropped');
});

test('list_artifacts: linked workstream by default, "all", name, query, kind, since', () => {
  const { c } = setup();
  reg(c, [
    { title: 'Roadmap', kind: 'slides', url: 'https://x.test/1', description: 'Q1 plan', at: '2026-01-01T00:00:00Z' },
    { title: 'Budget', kind: 'spreadsheet', url: 'https://x.test/2', at: '2026-03-01T00:00:00Z' },
    { title: 'Other', url: 'https://x.test/3', workstream: 'beta' },
  ]);
  const ls = a => c.opListArtifacts({ link: 'x', ...a });
  assert.deepEqual(ls({}).artifacts.map(a => a.title), ['Budget', 'Roadmap'], 'newest first');
  assert.equal(ls({ workstream: '*' }).total, 2);
  assert.equal(ls({ workstream: 'all' }).total, 3);
  assert.equal(ls({ workstream: 'beta' }).artifacts[0].workstream, 'Beta');
  assert.deepEqual(ls({ query: 'q1 PLAN' }).artifacts.map(a => a.title), ['Roadmap'], 'title and description, case ignored');
  assert.deepEqual(ls({ kind: 'Spreadsheet' }).artifacts.map(a => a.title), ['Budget']);
  assert.deepEqual(ls({ since: '2026-02-01' }).artifacts.map(a => a.title), ['Budget']);
  assert.equal(ls({}).artifacts[0].at, '2026-03-01T00:00:00.000Z');
  assert.throws(() => ls({ workstream: 'nope' }), /Unknown workstream/);
  assert.throws(() => ls({ since: 'soon' }), /ISO date/);
});
