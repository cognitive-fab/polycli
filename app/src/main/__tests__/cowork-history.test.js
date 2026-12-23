// The Cowork history (turns, inbox) lives outside state.json: moved once from an older
// state, loaded again at the next start, and still read by polycli_read and polycli_inbox.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.POLYCLI_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'polycli-cowork-history-'));
const { paths, ensureDirs } = require('../paths');
ensureDirs();
const store = require('../store');
const { Manager } = require('../sessions');
const { Cowork } = require('../cowork');
const { file } = require('../coworklog');

const made = [];
after(() => made.forEach(c => { clearInterval(c.timer); }));
const pty = { isLive: () => false, on() {}, off() {}, spawn() {}, write() {}, resize() {}, scrollback: () => '', pos: () => 0, since: () => '', kill() {}, dispose() {} };
const STATE = path.join(paths.data, 'state.json');
const start = () => { const m = new Manager(pty); const c = new Cowork(m); made.push(c); return { m, c }; };
const link = { id: 'L1', workstreamId: 'w1', state: 'active', sessions: [], tokenHash: 'x', title: 'task' };

test('a state from before the move: turns and inbox go to their files, a copy of the state is kept', async () => {
  const old = {
    version: 1, workstreams: [{ id: 'w1', name: 'alpha', folder: os.tmpdir() }], sessions: [], shells: [], ui: {},
    cowork: {
      links: [link], artifacts: [],
      turns: [{ id: 't_1', linkId: 'L1', sessionId: 's1', sessionName: 'main', clientRef: 'r1', text: 'question '.repeat(50), state: 'done', response: 'answer '.repeat(50), createdAt: 1, endedAt: 2, files: [] }],
      inbox: [{ id: 'm_1', workstreamId: 'w1', sessionId: 's1', sessionName: 'main', text: 'a brief', at: Date.now(), readBy: [] }],
    },
  };
  fs.writeFileSync(STATE, JSON.stringify(old, null, 2));
  const { m, c } = start();
  assert.equal(c.c.turns.length, 1);
  assert.equal(c.c.inbox.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(file('turns'), 'utf8'))[0].id, 't_1', 'written at once');
  assert.equal(JSON.parse(fs.readFileSync(file('inbox'), 'utf8'))[0].id, 'm_1');
  const json = JSON.parse(JSON.stringify(m.state));
  assert.equal('turns' in json.cowork, false, 'state.json no longer carries them');
  assert.equal('inbox' in json.cowork, false);
  assert.deepEqual(json.cowork.links.map(l => l.id), ['L1'], 'the rest stays');
  const kept = fs.readdirSync(path.join(paths.data, 'backups')).find(f => /before-cowork-files/.test(f));
  assert.ok(kept, 'the old state was copied first');
  assert.equal(JSON.parse(fs.readFileSync(path.join(paths.data, 'backups', kept), 'utf8')).cowork.turns.length, 1);
  await store.settled();
  assert.equal('turns' in JSON.parse(fs.readFileSync(STATE, 'utf8')).cowork, false);
  c.dispose();
});

test('the next start reads them back: a finished turn is still read, its client_ref still found', async () => {
  const { c } = start();
  c.link = () => c.c.links[0];
  c.activeLink = () => c.c.links[0];
  const v = await c.opRead({ link: 'x', turn_id: 't_1', wait_seconds: 0 });
  assert.equal(v.state, 'done');
  assert.match(v.response, /^answer answer/);
  assert.equal(c.c.turns.find(t => t.linkId === 'L1' && t.clientRef === 'r1').id, 't_1');
  c.dispose();
});

test('the inbox still gives each message once per link, across a restart', async () => {
  let { c } = start();
  c.activeLink = () => c.c.links[0];
  assert.deepEqual((await c.opInbox({ link: 'x' })).messages.map(x => x.message_id), ['m_1']);
  assert.deepEqual((await c.opInbox({ link: 'x' })).messages, []);
  await Promise.all(Object.values(c.logs).map(l => l.settled()));
  c.dispose();
  ({ c } = start());
  c.activeLink = () => c.c.links[0];
  assert.deepEqual((await c.opInbox({ link: 'x' })).messages, [], 'read stays read');
  c.dispose();
});

test('a change is written to the file, and nothing is written when nothing changed', async () => {
  const { c } = start();
  const log = c.logs.turns;
  await log.settled();
  const before = fs.statSync(file('turns')).mtimeMs;
  c.changed();
  await log.settled();
  assert.equal(fs.statSync(file('turns')).mtimeMs, before, 'same content: not rewritten');
  c.c.turns.push({ id: 't_2', linkId: 'L1', sessionId: 's1', sessionName: 'main', clientRef: 'r2', text: 'next', state: 'done', createdAt: 3, files: [] });
  c.changed();
  await log.settled();
  assert.deepEqual(JSON.parse(fs.readFileSync(file('turns'), 'utf8')).map(t => t.id), ['t_1', 't_2']);
  c.dispose();
});

test('turns an older polycli left in the state after the move are added, not lost', () => {
  const s = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  s.cowork.turns = [{ id: 't_3', linkId: 'L1', sessionId: 's1', clientRef: 'r3', text: 'from the older version', state: 'done', createdAt: 4, files: [] }, { id: 't_1', linkId: 'L1', text: 'a stale copy', state: 'done' }];
  fs.writeFileSync(STATE, JSON.stringify(s));
  const { c } = start();
  assert.deepEqual(c.c.turns.map(t => t.id), ['t_1', 't_2', 't_3']);
  assert.match(c.c.turns[0].text, /^question/, 'the file wins for a turn both have');
  c.dispose();
});

test('an unreadable history file is kept aside and the history starts empty', () => {
  fs.writeFileSync(file('inbox'), '[{"id":');
  const { c } = start();
  assert.deepEqual(c.c.inbox, []);
  assert.ok(fs.readdirSync(paths.data).some(f => /^cowork-inbox\.json\.corrupt-/.test(f)));
  c.dispose();
});
