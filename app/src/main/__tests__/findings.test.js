// Which polywatch findings still count as open (the badges in the rail).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.POLYCLI_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'polycli-findings-'));
require('../paths').ensureDirs();
const { Polywatch } = require('../polywatch');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'polycli-findings-repo-'));
const tree = path.join(root, '.claude', 'worktrees', 'wt');
fs.mkdirSync(path.join(tree, 'src'), { recursive: true });
const pw = Object.create(Polywatch.prototype);
const T = Date.now() - 3600e3;
const old = new Date(T - 600e3);
const write = (rel, when) => { const p = path.join(tree, rel); fs.writeFileSync(p, 'x'); if (when) fs.utimesSync(p, when, when); };
const review = (id, at, files, findings = [], session = 'S') => ({ id, at, session, files, findings });
const finding = file => ({ status: 'confirmed', severity: 'medium', file, claim: 'c' });
const repo = reviews => ({ root, reviews, outcomes: new Map() });
const fixed = (r, opts) => pw.findings(r, opts).map(f => [f.file, f.possiblyFixed]);

test('a file untouched since the finding still counts', () => {
  write('src/a.js', old);
  const r = repo([review('r1', T, ['.claude/worktrees/wt/src/a.js'], [finding('src/a.js')])]);
  assert.deepEqual(fixed(r, { sessionId: 'S', bases: [tree] }), [['src/a.js', false]]);
});

test('a file changed on disk after the finding no longer counts, whichever way its path is written', () => {
  write('src/a.js');   // now
  for (const name of ['src/a.js', '.claude/worktrees/wt/src/a.js', 'a.js']) {
    const r = repo([review('r1', T, ['.claude/worktrees/wt/src/a.js'], [finding(name)])]);
    assert.deepEqual(fixed(r, { sessionId: 'S', bases: [tree] }).map(x => x[1]), [true], name);
  }
});

test('a later turn of the same session on the file marks it, also when the two paths are written differently', () => {
  write('src/b.js', old);
  const r = repo([
    review('r1', T, ['.claude/worktrees/wt/src/b.js'], [finding('src/b.js')]),
    review('r2', T + 1000, ['.claude/worktrees/wt/src/b.js']),
  ]);
  assert.deepEqual(fixed(r, { sessionId: 'S', bases: [tree] }), [['src/b.js', true]]);
  const other = repo([
    review('r1', T, ['.claude/worktrees/wt/src/b.js'], [finding('src/b.js')]),
    review('r2', T + 1000, ['.claude/worktrees/wt/src/b.js'], [], 'another session'),
  ]);
  assert.deepEqual(fixed(other, { sessionId: 'S', bases: [tree] }), [['src/b.js', false]], 'another session, and the file is not newer');
});

test('a finding that names no single file, or a file that is gone, stays open', () => {
  const r = repo([review('r1', T, ['.claude/worktrees/wt/src/a.js'], [finding('src/a.js, src/b.js'), finding('.claude/worktrees/wt (change set)'), finding('src/gone.js')])]);
  assert.deepEqual(fixed(r, { sessionId: 'S', bases: [tree] }).map(x => x[1]), [false, false, false]);
});

test('a rated finding is not listed at all', () => {
  const r = repo([review('r1', T, [], [finding('src/a.js'), finding('src/b.js')])]);
  r.outcomes.set('r1#1', { verdict: 'real' });
  assert.deepEqual(pw.findings(r, { sessionId: 'S' }).map(f => f.n), [2]);
});
