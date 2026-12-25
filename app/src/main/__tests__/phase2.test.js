// Phase 2 of docs/design/plan-after-review.md: the adaptive poll, the transcript scan kept
// on disk, the prompt history cache, and terminal output sent in frames.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.POLYCLI_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'polycli-phase2-'));
const { paths, ensureDirs } = require('../paths');
ensureDirs();
const { Manager } = require('../sessions');
const { Artifacts } = require('../artifacts');
const { PtyFeed } = require('../ptyfeed');

const live = new Set();
const pty = { isLive: id => live.has(id), on() {}, off() {}, spawn() {}, write() {}, resize() {}, scrollback: () => '', pos: () => 0, since: () => '', kill() {}, dispose() {} };
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('the poll is frequent only while something settles, and rare when the window is hidden', () => {
  const m = new Manager(pty);
  const s = { id: 's1', workstreamId: 'w1', bgId: 'b1', state: 'idle', open: true, cwd: os.tmpdir(), header: {} };
  m.state.sessions.push(s);
  assert.equal(m.pollDelay(), 20000, 'nothing going on');
  s.state = 'busy';
  assert.equal(m.pollDelay(), 20000);
  m.windowShown = () => false;
  assert.equal(m.pollDelay(), 20000, 'hidden, but a session works');
  s.state = 'idle';
  assert.equal(m.pollDelay(), 60000, 'hidden and nothing runs');
  m.windowShown = () => true;
  s.opAt = Date.now();
  assert.equal(m.pollDelay(), 5000, 'just started, stopped or reopened');
  s.opAt = 0;
  m.endedPolls.set('s1', 1);
  assert.equal(m.pollDelay(), 5000, 'Claude said it ended: confirm soon');
  m.endedPolls.clear();
  m.blockedPolls.set('s1', 1);
  assert.equal(m.pollDelay(), 5000, 'an interrupted turn: settle soon');
  m.blockedPolls.clear();
  s.state = 'starting';
  live.add('s:s1');
  assert.equal(m.pollDelay(), 5000, 'attaching');
  live.clear();
});

test('Escape in a busy session asks Claude soon; typing does not', () => {
  const m = new Manager(pty);
  m.state.sessions.push({ id: 's1', workstreamId: 'w1', bgId: 'b1', state: 'busy', open: true, cwd: os.tmpdir(), header: {} });
  const asked = [];
  m.schedulePoll = ms => asked.push(ms);
  m.write('s:s1', 'a');
  m.write('s:unknown', '\x1b');
  assert.deepEqual(asked, []);
  m.write('s:s1', '\x1b');
  m.write('s:s1', '\x03');
  assert.deepEqual(asked, [1500, 1500]);
  m.state.sessions[0].state = 'idle';
  m.write('s:s1', '\x1b');
  assert.equal(asked.length, 2);
});

test('the workstreams on screen: the active one, the split panes, none when hidden', () => {
  const m = new Manager(pty);
  m.state.ui.activeWorkstream = 'a';
  assert.deepEqual([...m.shownWorkstreams()], ['a']);
  m.state.ui.split = { layout: 2, focus: 0, slots: [{ ws: 'a', tab: null }, { ws: 'b', tab: null }, { ws: 'c', tab: null }, { ws: null, tab: null }] };
  assert.deepEqual([...m.shownWorkstreams()].sort(), ['a', 'b']);
  m.windowShown = () => false;
  assert.equal(m.shownWorkstreams().size, 0);
});

test('the prompt history is read again only when its file changed', () => {
  const m = new Manager(pty);
  const s = { id: 'p1', workstreamId: 'w1', state: 'idle', cwd: os.tmpdir(), header: {} };
  m.state.sessions.push(s);
  assert.deepEqual(m.prompts('p1'), []);
  m.recordPrompt(s, { text: 'first' });
  assert.deepEqual(m.prompts('p1').map(p => p.text), ['first']);
  const read = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = (...a) => { reads++; return read(...a); };
  try {
    const a = m.prompts('p1');
    a.reverse().push({ text: 'a caller changes its copy' });
    assert.deepEqual(m.prompts('p1').map(p => p.text), ['first']);
    assert.equal(reads, 0, 'served from memory');
  } finally { fs.readFileSync = read; }
  m.recordPrompt(s, { text: 'second, longer' });
  assert.deepEqual(m.prompts('p1').map(p => p.text), ['first', 'second, longer']);
});

test('a transcript scan is kept on disk: the next start reads only what was added', async () => {
  const file = path.join(process.env.POLYCLI_HOME, 'transcript.jsonl');
  const doc = p => JSON.stringify({ type: 'assistant', timestamp: '2026-12-01T10:00:00Z', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: p } }] } }) + '\n';
  const one = path.join(os.homedir(), 'proj', 'one.md'), two = path.join(os.homedir(), 'proj', 'two.md');
  fs.writeFileSync(file, doc(one));
  const manager = { state: { sessions: [{ id: 's1', transcriptPath: file }] } };
  let a = new Artifacts(manager, null);
  await a.scan(file);
  assert.equal(a.scans.get(file).docs.size, 1);
  a.saveScans();
  const saved = JSON.parse(fs.readFileSync(path.join(paths.data, 'artifact-scans.json'), 'utf8'));
  assert.equal(saved.files[file].offset, fs.statSync(file).size);

  fs.appendFileSync(file, doc(two));
  a = new Artifacts(manager, null);
  assert.equal(a.scans.get(file).docs.size, 1, 'loaded');
  const { readNewLines } = require('../jsonl');
  const r = await readNewLines(file, a.scans.get(file).offset);
  assert.equal(r.lines.length, 1, 'only the new line is left to read');
  await a.scan(file);
  assert.deepEqual([...a.scans.get(file).docs.values()].map(d => path.basename(d.path)).sort(), ['one.md', 'two.md']);
  a.saveScans();

  // Another file under the same name (a different creation time): read from the start.
  const j = JSON.parse(fs.readFileSync(path.join(paths.data, 'artifact-scans.json'), 'utf8'));
  j.files[file].born = 1;
  j.files[file].docs = [{ path: path.join(os.homedir(), 'proj', 'stale.md'), at: 1 }];
  fs.writeFileSync(path.join(paths.data, 'artifact-scans.json'), JSON.stringify(j));
  a = new Artifacts(manager, null);
  await a.scan(file);
  assert.deepEqual([...a.scans.get(file).docs.values()].map(d => path.basename(d.path)).sort(), ['one.md', 'two.md']);
  clearTimeout(a.scanTimer);

  // Sessions polycli no longer lists are not kept; an unreadable file is ignored.
  manager.state.sessions = [];
  a.saveScans();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(paths.data, 'artifact-scans.json'), 'utf8')).files, {});
  fs.writeFileSync(path.join(paths.data, 'artifact-scans.json'), '{"v":1,"files":{"x":');
  assert.equal(new Artifacts(manager, null).scans.size, 0);
});

test('terminal output: only mounted terminals, one message per terminal per frame, in order', async () => {
  const sent = [];
  const feed = new PtyFeed((term, data) => sent.push([term, data]), { frameMs: 5 });
  feed.data('s:a', 'lost');
  assert.deepEqual(sent, []);
  feed.subscribe('s:a');
  feed.subscribe('s:b');
  for (const c of ['1', '2', '3']) feed.data('s:a', c);
  feed.data('s:b', 'x');
  feed.data('s:c', 'not mounted');
  assert.deepEqual(sent, [], 'nothing before the frame ends');
  await sleep(40);
  assert.deepEqual(sent, [['s:a', '123'], ['s:b', 'x']]);
  // A terminal mounted again gets its scrollback: what was waiting is in it, not sent twice.
  feed.data('s:a', 'in the scrollback');
  feed.subscribe('s:a');
  feed.data('s:a', 'after');
  feed.unsubscribe('s:b');
  feed.data('s:b', 'gone');
  await sleep(40);
  assert.deepEqual(sent.slice(2), [['s:a', 'after']]);
  assert.deepEqual(feed.stats, { chunks: 9, messages: 3, skipped: 3 });
});

test('a poll asked for while one runs is made right after it, not dropped', async () => {
  const m = new Manager(pty);
  const delays = [];
  const real = m.schedulePoll.bind(m);
  let release;
  m.pollOnce = () => new Promise(r => { release = r; });
  m.schedulePoll = ms => { delays.push(ms); if (delays.length === 1) real(1); };
  m.schedulePoll(1);
  await sleep(30);
  assert.equal(m.polling, true);
  m.pollSoon();                 // a SessionEnd hook, while `claude agents` is being asked
  assert.deepEqual(delays, [1], 'not scheduled now: the running poll would cancel it');
  release();
  await sleep(20);
  assert.deepEqual(delays, [1, 500]);
  m.pollSoon();
  assert.deepEqual(delays, [1, 500, 300], 'no poll running: scheduled at once');
});

test('counts left by sessions that are gone do not keep the poll fast', () => {
  const m = new Manager(pty);
  m.state.sessions.push({ id: 's1', workstreamId: 'w1', bgId: 'b1', state: 'closed', open: false, cwd: os.tmpdir(), header: {} });
  m.blockedPolls.set('s1', 1);
  m.endedPolls.set('deleted', 2);
  assert.equal(m.pollDelay(), 20000);
  assert.equal(m.blockedPolls.size + m.endedPolls.size, 0);
});

test('a state that could not be written is still owed to the next flush', async () => {
  const store = require('../store');
  const STATE = path.join(paths.data, 'state.json');
  store.save({ n: 1 });
  await store.settled();
  store.save({ n: 2 });
  const rename = fs.renameSync;
  fs.renameSync = () => { const e = new Error('held by another program'); e.code = 'EPERM'; throw e; };
  try { assert.throws(() => store.flush(), /held/); } finally { fs.renameSync = rename; }
  assert.equal(fs.readFileSync(STATE, 'utf8'), '{"n":1}');
  store.flush();                // the flush on quit
  assert.equal(fs.readFileSync(STATE, 'utf8'), '{"n":2}');
});

test('a Cowork history file that cannot be read now is not written over', () => {
  const { Log, file } = require('../coworklog');
  fs.writeFileSync(file('turns'), '[{"id":"t_1"}]');
  const read = fs.readFileSync;
  fs.readFileSync = (p, ...a) => { if (String(p) === file('turns')) { const e = new Error('locked'); e.code = 'EBUSY'; throw e; } return read(p, ...a); };
  const log = new Log('turns');
  let loaded;
  try { loaded = log.load(); } finally { fs.readFileSync = read; }
  assert.equal(loaded, null);
  log.get = () => [];
  log.flush();
  assert.equal(fs.readFileSync(file('turns'), 'utf8'), '[{"id":"t_1"}]');
  // A file that is simply not there yet is written as before.
  const fresh = new Log('inbox');
  assert.equal(fresh.load(), null);
  fresh.get = () => [{ id: 'm_1' }];
  fresh.flush();
  assert.equal(fs.readFileSync(file('inbox'), 'utf8'), '[{"id":"m_1"}]');
});

test('an answered permission prompt: "needs you" ends when Claude says twice that it works', async () => {
  const claude = require('../claude');
  const real = claude.agents;
  const m = new Manager(pty);
  const s = { id: 's1', workstreamId: 'w1', bgId: 'b1', state: 'needs-you', attention: { message: 'Claude needs your permission', since: 1 }, open: false, cwd: os.tmpdir(), header: {}, documents: [] };
  m.state.sessions.push(s);
  let entry = { id: 'b1', pid: 1, state: 'blocked' };
  claude.agents = async () => [entry];
  try {
    await m.pollOnce();
    assert.equal(s.state, 'needs-you', 'the prompt is on screen');
    assert.equal(m.pollDelay(), 20000);
    entry = { id: 'b1', pid: 1, status: 'busy', state: 'working' };
    await m.pollOnce();
    assert.equal(s.state, 'needs-you', 'one poll is not enough');
    assert.equal(m.pollDelay(), 5000, 'the second look comes soon');
    await m.pollOnce();
    assert.equal(s.state, 'busy');
    assert.equal(s.attention, null);
    assert.equal(m.workingPolls.size, 0);
    // A question on screen (AskUserQuestion) is not settled this way.
    Object.assign(s, { state: 'needs-you', asking: { since: 1 } });
    await m.pollOnce(); await m.pollOnce();
    assert.equal(s.state, 'needs-you');
  } finally { claude.agents = real; }
  // Keys typed in a session that waits ask Claude soon.
  s.asking = null;
  const asked = [];
  m.schedulePoll = ms => asked.push(ms);
  m.write('s:s1', '1');
  assert.deepEqual(asked, [1500]);
});
