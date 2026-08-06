const assert = require('node:assert/strict');
const test = require('node:test');
const { escapeHtml, escapeAttr, sanitizeImageUrl, makeInstanceKey, stableHash, LruCache } = require('../iframe/core.js');

test('escapes HTML and attributes', () => {
	assert.equal(escapeHtml('<script>&"\''), '&lt;script&gt;&amp;&quot;&#39;');
	assert.equal(escapeAttr('a`b'), 'a&#96;b');
});

test('accepts safe image schemes only', () => {
	assert.equal(sanitizeImageUrl('data:image/png;base64,abc'), 'data:image/png;base64,abc');
	assert.equal(sanitizeImageUrl('https://example.test/a.png'), 'https://example.test/a.png');
	assert.equal(sanitizeImageUrl('javascript:alert(1)'), '');
});

test('creates stable composite schematic identities', () => {
	assert.equal(makeInstanceKey('page-a', 'R1'), 'page-a::R1');
	assert.equal(stableHash('same'), stableHash('same'));
	assert.notEqual(stableHash('same'), stableHash('other'));
});

test('evicts least recently used entries', () => {
	const cache = new LruCache(2);
	cache.set('a', 1);
	cache.set('b', 2);
	assert.equal(cache.get('a'), 1);
	cache.set('c', 3);
	assert.equal(cache.has('b'), false);
	assert.equal(cache.get('a'), 1);
	assert.equal(cache.get('c'), 3);
});
