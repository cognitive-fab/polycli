// Topics and saved searches: normalization, rename, merge, delete, counts.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const T = require('../topics');

const fresh = () => {
  const c = { artifacts: [{ id: 'a1', topics: ['pyramid', 'JEPA'] }, { id: 'a2', topics: ['pyramids'] }, { id: 'a3', topics: ['pyramid'] }, { id: 'a4' }] };
  T.ensure(c);
  T.add(c, ['pyramid', 'JEPA', 'pyramids'], 1);
  return c;
};

test('old artifacts load with no topics', () => {
  const c = { artifacts: [{ id: 'a' }, { id: 'b', topics: ['x'] }] };
  T.ensure(c);
  assert.deepEqual(c.artifacts.map(a => a.topics), [[], ['x']]);
  assert.deepEqual([c.topics, c.savedSearches], [[], []]);
});

test('names are trimmed, compared ignoring case, shown as first written, at most 40 long', () => {
  const c = fresh();
  assert.equal(T.normTopic('  Quantum   Field '), 'Quantum Field');
  assert.throws(() => T.normTopic('   '), /empty/);
  assert.throws(() => T.normTopic('x'.repeat(41)), /40/);
  assert.equal(T.normTopic('x'.repeat(40)).length, 40);
  assert.throws(() => T.normTopic(7), /text/);
  assert.deepEqual(T.resolve(c, ['jepa', ' PYRAMID ', 'Jepa']), ['JEPA', 'pyramid'], 'listed names win, repeats go');
  assert.deepEqual(T.resolve(c, ['Macro']), ['Macro'], 'a new name keeps its spelling');
  assert.equal(c.topics.length, 3, 'resolve changes nothing');
  T.add(c, ['Macro', 'macro'], 5);
  assert.deepEqual(c.topics.map(t => t.name), ['pyramid', 'JEPA', 'pyramids', 'Macro']);
  assert.throws(() => T.resolve(c, 'pyramid'), /list/);
  assert.throws(() => T.resolve(c, Array.from({ length: 11 }, (_, i) => 't' + i)), /At most 10/);
});

test('rename updates every artifact; a name that exists is refused', () => {
  const c = fresh();
  assert.deepEqual(T.rename(c, 'PYRAMIDS', 'Great Pyramid'), { name: 'Great Pyramid', artifacts: 1 });
  assert.deepEqual(c.artifacts[1].topics, ['Great Pyramid']);
  assert.ok(T.find(c, 'great pyramid'));
  assert.equal(T.find(c, 'pyramids'), null);
  assert.throws(() => T.rename(c, 'JEPA', 'great pyramid'), /merge/);
  assert.deepEqual(T.rename(c, 'jepa', 'jepa'), { name: 'jepa', artifacts: 1 }, 'only the spelling changes');
  assert.deepEqual(c.artifacts[0].topics, ['pyramid', 'jepa']);
  assert.throws(() => T.rename(c, 'nope', 'x'), /No topic/);
});

test('merge A into B: artifacts have B (once), A is gone', () => {
  const c = fresh();
  c.artifacts.push({ id: 'a5', topics: ['pyramids', 'pyramid'] });
  assert.deepEqual(T.merge(c, 'pyramids', 'pyramid'), { name: 'pyramid', artifacts: 4 });
  assert.deepEqual(c.artifacts.map(a => a.topics), [['pyramid', 'JEPA'], ['pyramid'], ['pyramid'], [], ['pyramid']]);
  assert.deepEqual(c.topics.map(t => t.name), ['pyramid', 'JEPA']);
  assert.throws(() => T.merge(c, 'pyramid', 'PYRAMID'), /different/);
  assert.throws(() => T.merge(c, 'x', 'pyramid'), /No topic/);
  assert.throws(() => T.merge(c, 'pyramid', 'x'), /No topic/);
});

test('delete removes the topic from every artifact', () => {
  const c = fresh();
  T.remove(c, 'Pyramid');
  assert.deepEqual(c.artifacts.map(a => a.topics), [['JEPA'], ['pyramids'], [], []]);
  assert.deepEqual(c.topics.map(t => t.name), ['JEPA', 'pyramids']);
  assert.throws(() => T.remove(c, 'pyramid'), /No topic/);
});

test('counts: artifacts per topic, most used first', () => {
  const c = fresh();
  assert.deepEqual(T.counts(c).map(t => [t.name, t.count]), [['pyramid', 2], ['JEPA', 1], ['pyramids', 1]]);
});

test('saved searches: name, query, same name replaces, delete', () => {
  const c = fresh();
  const s = T.saveSearch(c, { name: ' Pyramid designs ', query: 'topic:pyramid kind:design' }, 'q1', 9);
  assert.deepEqual(s, { id: 'q1', name: 'Pyramid designs', query: 'topic:pyramid kind:design', createdAt: 9 });
  T.saveSearch(c, { name: 'pyramid DESIGNS', query: 'topic:pyramid' }, 'q2', 10);
  assert.equal(c.savedSearches.length, 1);
  assert.equal(c.savedSearches[0].query, 'topic:pyramid');
  assert.equal(c.savedSearches[0].id, 'q1', 'the id stays');
  assert.throws(() => T.saveSearch(c, { name: '', query: 'x' }, 'q', 1), /name/);
  assert.throws(() => T.saveSearch(c, { name: 'x', query: '  ' }, 'q', 1), /empty/);
  assert.throws(() => T.saveSearch(c, { name: 'x'.repeat(61), query: 'x' }, 'q', 1), /60/);
  T.deleteSearch(c, 'q1');
  assert.equal(c.savedSearches.length, 0);
  assert.throws(() => T.deleteSearch(c, 'q1'), /No such/);
});
