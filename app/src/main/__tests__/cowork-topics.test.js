// Topics through the Cowork bridge and the Artifacts view: add (with and without topics),
// list filters, list_topics, rename/merge/delete, saved searches, registering what a
// session made, moving what Cowork filed.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.POLYCLI_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'polycli-cowork-topics-'));
require('../paths').ensureDirs();
const { Manager } = require('../sessions');
const { Cowork } = require('../cowork');
const { Artifacts } = require('../artifacts');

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
  m.state.sessions = [];
  const sess = (id, name, over = {}) => ({ id, workstreamId: 'w1', name, role: name, cwd: os.tmpdir(), open: true, state: 'idle', ...over });
  const c = new Cowork(m);
  made.push(c);
  const l = { id: 'L1', workstreamId: 'w1', state: 'active', sessions: [], tokenHash: 'x', title: 'task' };
  c.c.links.push(l);
  c.activeLink = () => l;
  return { m, c, sess };
}
const reg = (c, items) => c.opArtifacts({ link: 'x', items });

test('topics on add: new names join the list; a repeat replaces them when given, keeps them when absent', () => {
  const { c } = setup();
  assert.equal(reg(c, [{ title: 'A', url: 'https://x.test/a', topics: ['Pyramid', ' jepa '] }]).added, 1);
  assert.deepEqual(c.c.artifacts[0].topics, ['Pyramid', 'jepa']);
  assert.deepEqual(c.c.topics.map(t => t.name), ['Pyramid', 'jepa']);
  // absent: the artifact keeps its topics, and an identical repeat is a duplicate
  assert.equal(reg(c, [{ title: 'A', url: 'https://x.test/a' }]).duplicate, 1);
  assert.deepEqual(c.c.artifacts[0].topics, ['Pyramid', 'jepa']);
  assert.equal(reg(c, [{ title: 'A2', url: 'https://x.test/a' }]).updated, 1);
  assert.deepEqual(c.c.artifacts[0].topics, ['Pyramid', 'jepa'], 'a new title keeps the topics');
  // given: they replace (and the list gets the new one)
  assert.equal(reg(c, [{ title: 'A2', url: 'https://x.test/a', topics: ['PYRAMID', 'macro'] }]).updated, 1);
  assert.deepEqual(c.c.artifacts[0].topics, ['Pyramid', 'macro'], 'the listed spelling wins');
  assert.deepEqual(c.c.topics.map(t => t.name), ['Pyramid', 'jepa', 'macro']);
  // given and the same: a duplicate; given and empty: clears
  assert.equal(reg(c, [{ title: 'A2', url: 'https://x.test/a', topics: ['macro', 'pyramid'] }]).duplicate, 1);
  assert.equal(reg(c, [{ title: 'A2', url: 'https://x.test/a', topics: [] }]).updated, 1);
  assert.deepEqual(c.c.artifacts[0].topics, []);
});

test('a bad topic is an error for its item only, and adds nothing to the list', () => {
  const { c } = setup();
  const r = reg(c, [
    { title: 'A', url: 'https://x.test/a', topics: ['ok', 'x'.repeat(41)] },
    { title: 'B', url: 'https://x.test/b', topics: 'ok' },
    { title: 'C', url: 'https://x.test/c', topics: ['fine'] },
  ]);
  assert.deepEqual(r.results.map(x => x.status), ['error', 'error', 'added']);
  assert.deepEqual(c.c.topics.map(t => t.name), ['fine']);
});

test('the single op takes topics; list_topics counts; list filters by topic and search and shows topics', () => {
  const { c } = setup();
  c.opArtifact({ link: 'x', title: 'Roadmap', url: 'https://x.test/1', kind: 'design', topics: ['pyramid'] });
  reg(c, [
    { title: 'Budget', url: 'https://x.test/2', kind: 'spreadsheet', topics: ['pyramid', 'macro'], at: '2026-01-01T00:00:00Z' },
    { title: 'Other', url: 'https://x.test/3', topics: ['macro'], workstream: 'beta' },
  ]);
  assert.deepEqual(c.opListTopics({ link: 'x' }).topics, [{ name: 'macro', artifacts: 2 }, { name: 'pyramid', artifacts: 2 }]);
  const ls = a => c.opListArtifacts({ link: 'x', ...a });
  assert.deepEqual(ls({ topic: 'PYRAMID' }).artifacts.map(a => a.title).sort(), ['Budget', 'Roadmap']);
  assert.deepEqual(ls({ search: 'topic:pyramid topic:macro' }).artifacts.map(a => a.title), ['Budget']);
  assert.deepEqual(ls({ search: 'kind:design' }).artifacts.map(a => a.title), ['Roadmap']);
  assert.deepEqual(ls({ search: 'topic:macro', workstream: 'all' }).artifacts.map(a => a.workstream).sort(), ['Beta', 'alpha']);
  assert.deepEqual(ls({ search: 'ws:beta' }).artifacts.map(a => a.title), ['Other'], 'a ws: in the search looks everywhere');
  assert.deepEqual(ls({ search: 'since:2026-06-01' }).artifacts.map(a => a.title), ['Roadmap']);
  assert.deepEqual(ls({ search: 'budget' }).artifacts[0].topics, ['pyramid', 'macro']);
  assert.deepEqual(ls({ topic: 'pyramid', search: 'kind:design' }).artifacts.map(a => a.title), ['Roadmap'], 'both filters apply');
});

test('rename, merge and delete reach the artifacts that the bridge lists', () => {
  const { c } = setup();
  reg(c, [{ title: 'A', url: 'https://x.test/a', topics: ['pyramid'] }, { title: 'B', url: 'https://x.test/b', topics: ['pyramids'] }]);
  c.mergeTopics({ from: 'pyramids', into: 'pyramid' });
  assert.deepEqual(c.opListTopics({ link: 'x' }).topics, [{ name: 'pyramid', artifacts: 2 }]);
  c.renameTopic({ from: 'pyramid', to: 'Great Pyramid' });
  assert.deepEqual(c.c.artifacts.map(a => a.topics), [['Great Pyramid'], ['Great Pyramid']]);
  c.deleteTopic({ name: 'great pyramid' });
  assert.deepEqual(c.c.artifacts.map(a => a.topics), [[], []]);
  assert.deepEqual(c.opListTopics({ link: 'x' }).topics, []);
});

test('saved searches live in the Cowork state and come with the snapshot', () => {
  const { c } = setup();
  const s = c.saveSearch({ name: 'Pyramid designs', query: 'topic:pyramid kind:design' });
  assert.match(s.id, /^q_/);
  assert.deepEqual(c.snapshot().savedSearches, [{ id: s.id, name: 'Pyramid designs', query: 'topic:pyramid kind:design' }]);
  c.deleteSearch({ id: s.id });
  assert.deepEqual(c.snapshot().savedSearches, []);
});

test('the view: all workstreams in one list, marked by the search; a topic on a session-made item registers it', async () => {
  const { m, c, sess } = setup();
  const arts = new Artifacts(m, c);
  const doc = path.join(os.tmpdir(), 'polycli-cowork-doc.md');
  fs.writeFileSync(doc, '# x');
  m.state.sessions.push(sess('s1', 'main', { documents: [{ path: doc, at: 5 }] }));
  reg(c, [
    { title: 'Roadmap', url: 'https://x.test/1', kind: 'design', topics: ['pyramid'], at: '2026-01-01T00:00:00Z' },
    { title: 'Other', url: 'https://x.test/3', topics: ['macro'], workstream: 'beta' },
  ]);
  const all = await arts.find(null, 'topic:pyramid');
  assert.deepEqual(all.items.map(i => [i.title, i.workstream, i.match]).sort(), [['Other', 'Beta', false], ['Roadmap', 'alpha', true], ['polycli-cowork-doc.md', 'alpha', false]]);
  assert.ok(all.items.every(i => i.key === `${i.wsId}/${i.id}`));
  assert.equal((await arts.find('w1', 'ws:beta')).items.filter(i => i.match).length, 0);
  // the session's document gets a topic: it is registered in its workstream, still one row
  const docItem = all.items.find(i => i.path === doc);
  assert.equal(docItem.fromSession, true);
  c.setItemTopics('w1', docItem, ['macro']);
  const again = (await arts.find('w1', 'topic:macro')).items.filter(i => i.match);
  assert.deepEqual(again.map(i => i.path), [doc]);
  assert.deepEqual(again[0].topics, ['macro']);
  assert.equal((await arts.find('w1', '')).items.filter(i => i.path === doc).length, 1);
  assert.throws(() => c.moveItem('w1', again[0], 'w2'), /session made/);
  fs.rmSync(doc, { force: true });
});

test('moving what Cowork filed: to another workstream; not onto a copy, not to an archived one', async () => {
  const { m, c } = setup();
  const arts = new Artifacts(m, c);
  reg(c, [{ title: 'A', url: 'https://x.test/a' }, { title: 'A', url: 'https://x.test/a', workstream: 'beta' }, { title: 'B', url: 'https://x.test/b' }]);
  const items = (await arts.find('w1', '')).items;
  const itemA = items.find(i => i.title === 'A'), itemB = items.find(i => i.title === 'B');
  assert.throws(() => c.moveItem('w1', itemA, 'w2'), /has this artifact already/);
  assert.throws(() => c.moveItem('w1', itemB, 'w3'), /not archived/);
  assert.throws(() => c.moveItem('w1', itemB, 'nope'), /not archived/);
  assert.deepEqual(c.moveItem('w1', itemB, 'w2'), { workstreamId: 'w2' });
  assert.equal(c.c.artifacts.find(a => a.title === 'B').workstreamId, 'w2');
  assert.deepEqual((await arts.find('w1', '')).items.map(i => i.title), ['A']);
});
