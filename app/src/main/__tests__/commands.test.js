// Commands in a session's reply that get a run button, and the runs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const { Commands, extract, withoutPwsh } = require('../commands');

const texts = t => extract(t).map(c => c.text);

test('a command in a code span is offered; a file name, a bare tool name and a placeholder are not', () => {
  assert.deepEqual(texts('Pull with `git -C C:\\Users\\me\\code\\x pull --ff-only`, then restart.'), ['git -C C:\\Users\\me\\code\\x pull --ff-only']);
  assert.deepEqual(texts('See `app/src/main.js`, the `npm` scripts and `CHANGELOG.md`.'), []);
  assert.deepEqual(texts('Run `node --test src/<name>.test.js` or `git checkout -- …`.'), []);
  assert.deepEqual(texts('Type `! git status` or `$ cd app && npm test`.'), ['git status', 'cd app && npm test']);
  assert.deepEqual(texts('`FOO=1 npm run build` and `C:\\tools\\git.exe status -s`'), ['FOO=1 npm run build', 'C:\\tools\\git.exe status -s']);
});

test('a fenced block is one command, in the order of the reply; code and output blocks are left alone', () => {
  const reply = 'First `npm test`.\n\n```bash\n$ git status\n# a comment\nnpm run smoke -- ui\n```\n\n```js\nconst git = 1;\n```\n\n```\nOn branch master\nnothing to commit\n```\n\n```powershell\nGet-ChildItem app\n```\nThen `git log --oneline -3`.';
  assert.deepEqual(extract(reply), [
    { text: 'npm test', shell: null },
    { text: 'git status\nnpm run smoke -- ui', shell: 'bash' },
    { text: 'Get-ChildItem app', shell: 'pwsh' },
    { text: 'git log --oneline -3', shell: null },
  ]);
});

test('the same command is offered once, at most six are, and nothing comes from an empty reply', () => {
  assert.deepEqual(texts('`git status -s` and again `git status -s`'), ['git status -s']);
  assert.equal(extract(Array.from({ length: 9 }, (_, i) => `\`git show HEAD~${i}\``).join(' ')).length, 6);
  assert.deepEqual(extract(undefined), []);
  assert.deepEqual(extract('`git status \x1b[31m -s`'), [], 'a control character');
});

const manager = sessions => ({ session: id => { const s = sessions.find(x => x.id === id); if (!s) throw new Error('no such session'); return s; } });
const finished = (c, run) => new Promise(resolve => { const on = ev => { if (ev.run === run && ev.kind === 'end') { c.off('event', on); resolve(ev); } }; c.on('event', on); });

test('a run: only a command of the session\'s own list, in its folder, with its output and exit code', async () => {
  const s = { id: 's1', cwd: os.tmpdir(), commands: [{ text: 'echo polycli-run-ok', shell: null }, { text: 'node -e "process.exit(3)"', shell: null }] };
  const c = new Commands(manager([s]));
  assert.throws(() => c.run('s1', 5, 'echo polycli-run-ok'), /no longer offered/);
  assert.throws(() => c.run('nobody', 0, 'echo polycli-run-ok'), /no such session/);
  assert.throws(() => c.run('s1', 0, 'echo something-else'), /no longer offered/, 'the list changed under the button');
  const r = c.run('s1', 0, 'echo polycli-run-ok');
  assert.equal(r.cwd, os.tmpdir());
  const end = await finished(c, r.run);
  assert.equal(end.code, 0);
  const rep = c.report(r.run);
  assert.equal(rep.sessionId, 's1');
  assert.equal(rep.parts.length, 2);
  assert.match(rep.parts[0], /exit code 0/);
  assert.doesNotMatch(rep.parts[0], /\n/, 'the typed line is one line');
  assert.match(rep.parts[1], /^echo polycli-run-ok\n\nOutput:\npolycli-run-ok/);
  const r2 = c.run('s1', 1, s.commands[1].text);
  assert.equal((await finished(c, r2.run)).code, 3);
  assert.match(c.report(r2.run).parts[1], /\(none\)$/);
});

test('a run can be stopped, and is not reported while it runs', async () => {
  const s = { id: 's1', cwd: os.tmpdir(), commands: [{ text: 'node -e "setTimeout(() => {}, 60000)"', shell: null }] };
  const c = new Commands(manager([s]));
  const r = c.run('s1', 0, s.commands[0].text);
  assert.throws(() => c.report(r.run), /still running/);
  await new Promise(x => setTimeout(x, 1500));
  const t = Date.now();
  assert.equal(c.stop(r.run), true);
  const end = await finished(c, r.run);
  assert.ok(Date.now() - t < 10000);
  assert.notEqual(end.code, 0);
  assert.equal(c.stop(r.run), false, 'nothing left to stop');
});

test('a command written twice keeps its first place', () => {
  assert.deepEqual(texts('First `git status`, then `npm test`.\n\n```bash\ngit status\n```\n'), ['git status', 'npm test']);
});

test('without PowerShell 7: the same script in Windows PowerShell, or cmd when the line needs && or ||', () => {
  const inv = { file: 'pwsh.exe', args: ['-Command', 'x'] };
  assert.deepEqual(withoutPwsh({ text: 'git status -s' }, inv), { file: 'powershell.exe', args: inv.args, shell: 'powershell' });
  const cmd = withoutPwsh({ text: 'cd app && npm test' }, inv);
  assert.equal(cmd.file, 'cmd.exe');
  assert.equal(cmd.args.at(-1), 'cd app && npm test');
});
