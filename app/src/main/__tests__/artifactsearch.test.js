// The artifact search syntax: one parser for the view, the palette and the bridge.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { tokenize, parse, matches, toggleTopic } = require('../artifactsearch');

const NOW = Date.parse('2026-12-16T12:00:00Z');
const item = (over = {}) => ({ title: 'Roadmap Q1', description: 'The plan for the Pyramid', kind: 'design', topics: ['pyramid', 'JEPA'], workstream: 'polywork', at: Date.parse('2026-12-10T00:00:00Z'), ...over });

test('free words must all match the title or description, ignoring case', () => {
  const p = parse('ROADMAP pyramid', NOW);
  assert.deepEqual(p.terms, ['roadmap', 'pyramid']);
  assert.equal(matches(p, item()), true, 'one word in the title, one in the description');
  assert.equal(matches(parse('roadmap budget', NOW), item()), false);
  assert.equal(matches(parse('', NOW), item()), true, 'an empty search matches all');
});

test('operators: topic, kind, ws, since', () => {
  assert.equal(matches(parse('topic:jepa', NOW), item()), true, 'topics ignore case');
  assert.equal(matches(parse('topic:pyramid topic:jepa', NOW), item()), true, 'a repeated topic needs all of them');
  assert.equal(matches(parse('topic:pyramid topic:macro', NOW), item()), false);
  assert.equal(matches(parse('kind:Design', NOW), item()), true);
  assert.equal(matches(parse('kind:slides', NOW), item()), false);
  assert.equal(matches(parse('kind:slides kind:design', NOW), item()), true, 'a repeated kind: any of them');
  assert.equal(matches(parse('ws:polywork', NOW), item()), true);
  assert.equal(matches(parse('ws:library ws:polywork', NOW), item()), true);
  assert.equal(matches(parse('ws:library', NOW), item()), false);
  assert.equal(matches(parse('since:2026-12-01', NOW), item()), true);
  assert.equal(matches(parse('since:2026-12-11', NOW), item()), false);
  assert.equal(matches(parse('since:7d', NOW), item()), true, '6 days old');
  assert.equal(matches(parse('since:3d', NOW), item()), false);
  assert.equal(matches(parse('roadmap topic:pyramid kind:design ws:polywork since:30d', NOW), item()), true, 'all together');
});

test('quotes keep a value with spaces together; quoted free text is a phrase', () => {
  const p = parse('topic:"declared worlds" "the plan"', NOW);
  assert.deepEqual(p.topics, ['declared worlds']);
  assert.deepEqual(p.terms, ['the plan']);
  assert.equal(matches(p, item({ topics: ['Declared Worlds'] })), true);
  assert.equal(matches(parse('"plan the"', NOW), item()), false, 'a phrase is not split into words');
  assert.deepEqual(parse('topic:"say \\"hi\\""', NOW).topics, ['say "hi"']);
  assert.deepEqual(parse('topic:"unclosed value', NOW).topics, ['unclosed value']);
});

test('an unknown operator, an empty value or a bad date is free text', () => {
  assert.deepEqual(parse('author:jj', NOW).terms, ['author:jj']);
  assert.deepEqual(parse('topic:', NOW).terms, ['topic:']);
  assert.deepEqual(parse('since:soon', NOW).terms, ['since:soon']);
  assert.deepEqual(parse('https://x.test/a', NOW).terms, ['https://x.test/a']);
  assert.equal(parse('author:jj', NOW).hasOps, false);
  assert.equal(matches(parse('author:jj', NOW), item({ title: 'by author:jj' })), true);
  assert.equal(parse('TOPIC:x', NOW).topics[0], 'x', 'operator names ignore case');
});

test('tokenize keeps each token as written', () => {
  assert.deepEqual(tokenize('a topic:"b c"  "d e"').map(t => t.raw), ['a', 'topic:"b c"', '"d e"']);
});

test('toggleTopic adds topic:name, quoting when needed, or removes it', () => {
  assert.equal(toggleTopic('roadmap', 'pyramid'), 'roadmap topic:pyramid');
  assert.equal(toggleTopic('roadmap topic:pyramid', 'Pyramid'), 'roadmap');
  assert.equal(toggleTopic('', 'declared worlds'), 'topic:"declared worlds"');
  assert.equal(toggleTopic('topic:"declared worlds" kind:design', 'declared worlds'), 'kind:design');
  assert.equal(toggleTopic('topic:a topic:b', 'a'), 'topic:b');
});

test('toggle works for kind and since; since holds one value; operators lists what is on', () => {
  const { toggle, operators } = require('../artifactsearch');
  assert.equal(toggle('x', 'kind', 'claude.ai artifact'), 'x kind:"claude.ai artifact"');
  assert.equal(toggle('x kind:"claude.ai artifact"', 'kind', 'Claude.ai Artifact'), 'x');
  assert.equal(toggle('since:30d x', 'since', '7d'), 'x since:7d', 'a new date replaces the old one');
  assert.equal(toggle('x since:7d', 'since', '7d'), 'x');
  assert.deepEqual(operators('a topic:"b c" ws: kind:d'), [{ op: 'topic', value: 'b c' }, { op: 'kind', value: 'd' }]);
});
