import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalUrl,
  normaliseTitle,
  titleTokens,
  jaccard,
  dedupKey,
  stripHtml,
} from '../dist/ingest/normalize.js';

test('canonicalUrl strips tracking parameters', () => {
  assert.equal(
    canonicalUrl('https://example.com/post?utm_source=x&utm_medium=y&id=7'),
    'https://example.com/post?id=7',
  );
});

test('canonicalUrl upgrades scheme, drops www, hash and trailing slash', () => {
  assert.equal(canonicalUrl('http://www.Example.com/a/b/#section'), 'https://example.com/a/b');
});

test('canonicalUrl sorts remaining query parameters for stability', () => {
  assert.equal(canonicalUrl('https://e.com/p?b=2&a=1'), canonicalUrl('https://e.com/p?a=1&b=2'));
});

test('canonicalUrl drops default ports and credentials', () => {
  assert.equal(canonicalUrl('https://user:pass@example.com:443/x'), 'https://example.com/x');
});

test('canonicalUrl returns input unchanged when unparseable', () => {
  assert.equal(canonicalUrl('not a url'), 'not a url');
});

test('dedupKey is stable and distinguishes different stories', () => {
  const a = dedupKey('https://e.com/x', 'Same Title');
  const b = dedupKey('https://e.com/x', 'Same Title');
  const c = dedupKey('https://e.com/y', 'Same Title');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(a.length, 32);
});

test('normaliseTitle collapses smart punctuation and whitespace', () => {
  assert.equal(normaliseTitle('It’s   here — now'), "It's here - now");
});

test('titleTokens removes stop words and duplicates', () => {
  const tokens = titleTokens('The New NVIDIA GPU and the New GPU');
  assert.ok(tokens.includes('nvidia'));
  assert.ok(tokens.includes('gpu'));
  assert.ok(!tokens.includes('the'));
  assert.equal(new Set(tokens).size, tokens.length);
});

test('jaccard scores overlap correctly', () => {
  assert.equal(jaccard(['a', 'b'], ['a', 'b']), 1);
  assert.equal(jaccard(['a'], ['b']), 0);
  assert.equal(jaccard([], ['a']), 0);
  assert.ok(jaccard(['a', 'b', 'c'], ['a', 'b', 'd']) > 0.4);
});

test('stripHtml removes scripts, tags and decodes entities', () => {
  const html = '<p>Hello &amp; welcome</p><script>evil()</script><b>bold</b>&#65;';
  const text = stripHtml(html);
  assert.ok(text.includes('Hello & welcome'));
  assert.ok(text.includes('bold'));
  assert.ok(!text.includes('evil'));
  assert.ok(text.includes('A'));
});
