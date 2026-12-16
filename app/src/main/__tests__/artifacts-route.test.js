// Opening a listed artifact: a url goes to the user's browser, a file stays in the app,
// a url that is not https is refused.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { routeOpen } = require('../artifacts');

test('an https url goes to the browser, claude.ai or any other', () => {
  assert.deepEqual(routeOpen({ url: 'https://claude.ai/artifact/LtKbcq4nSz2xGpVim9Qiky' }), { where: 'browser', url: 'https://claude.ai/artifact/LtKbcq4nSz2xGpVim9Qiky' });
  assert.equal(routeOpen({ url: 'https://example.com/a' }).where, 'browser');
  assert.equal(routeOpen({ url: 'HTTPS://example.com/a' }).where, 'browser');
});

test('a url wins over the local copy beside it', () => {
  assert.equal(routeOpen({ url: 'https://claude.ai/artifact/x', path: 'C:\\w\\page.html' }).where, 'browser');
});

test('a file with no url stays in the app', () => {
  assert.deepEqual(routeOpen({ url: null, path: 'C:\\w\\notes.md' }), { where: 'app' });
  assert.deepEqual(routeOpen({ path: 'C:\\w\\page.html' }), { where: 'app' });
});

test('a url that is not https is refused', () => {
  for (const url of ['http://example.com', 'file:///C:/secret.txt', 'javascript:alert(1)', 'ftp://x.test/a', 'claude.ai/artifact/x'])
    assert.throws(() => routeOpen({ url }), /Only https/, url);
});
