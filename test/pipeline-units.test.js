import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFeed } from '../dist/ingest/rss.js';
import { parseJsonStrict } from '../dist/llm/ollama.js';
import { formatBriefing } from '../dist/deliver/format.js';
import { normalisePhone, toChatId } from '../dist/config.js';

const source = {
  id: 's',
  name: 'S',
  url: 'https://s.test/feed',
  weight: 1,
  topics: ['ai-industry'],
  kind: 'news',
};

const recent = new Date(Date.now() - 3_600_000).toUTCString();

test('parses RSS 2.0', () => {
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel>
    <item><title>First item</title><link>https://s.test/1</link><pubDate>${recent}</pubDate>
    <description>Body text here</description></item></channel></rss>`;
  const items = parseFeed(xml, source);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'First item');
  assert.equal(items[0].link, 'https://s.test/1');
  assert.ok(items[0].summary.includes('Body text'));
});

test('parses Atom with link href attributes', () => {
  const xml = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">
    <entry><title>Atom item</title><link rel="alternate" href="https://s.test/2"/>
    <updated>${new Date(Date.now() - 7_200_000).toISOString()}</updated>
    <summary>Atom body</summary></entry></feed>`;
  const items = parseFeed(xml, source);
  assert.equal(items.length, 1);
  assert.equal(items[0].link, 'https://s.test/2');
});

test('parses RDF style feeds', () => {
  const xml = `<?xml version="1.0"?><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/">
    <item rdf:about="https://s.test/3"><title>RDF item</title><link>https://s.test/3</link>
    <dc:date>${new Date(Date.now() - 3_600_000).toISOString()}</dc:date></item></rdf:RDF>`;
  const items = parseFeed(xml, source);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'RDF item');
});

test('drops items older than the age window', () => {
  const old = new Date(Date.now() - 400 * 3_600_000).toUTCString();
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel>
    <item><title>Ancient</title><link>https://s.test/old</link><pubDate>${old}</pubDate></item></channel></rss>`;
  assert.equal(parseFeed(xml, source).length, 0);
});

test('drops items with no usable link or title', () => {
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel>
    <item><title>No link</title><pubDate>${recent}</pubDate></item>
    <item><link>https://s.test/4</link><pubDate>${recent}</pubDate></item></channel></rss>`;
  assert.equal(parseFeed(xml, source).length, 0);
});

test('handles an empty feed without throwing', () => {
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Empty</title></channel></rss>`;
  assert.deepEqual(parseFeed(xml, source), []);
});

test('handles a single item not wrapped in an array', () => {
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel>
    <item><title>Only one</title><link>https://s.test/5</link><pubDate>${recent}</pubDate></item></channel></rss>`;
  assert.equal(parseFeed(xml, source).length, 1);
});

test('parseJsonStrict handles fences, think blocks and nested braces', () => {
  assert.deepEqual(parseJsonStrict('<think>reasoning</think>{"a":1}'), { a: 1 });
  assert.deepEqual(parseJsonStrict('```json\n{"b":{"c":2}}\n```'), { b: { c: 2 } });
  assert.deepEqual(parseJsonStrict('prefix {"d":"brace } inside"} suffix'), { d: 'brace } inside' });
  assert.deepEqual(parseJsonStrict('{"e":"escaped \\" quote"}'), { e: 'escaped " quote' });
});

test('parseJsonStrict throws on genuinely broken output', () => {
  assert.throws(() => parseJsonStrict('no json at all here'));
  assert.throws(() => parseJsonStrict('{"unterminated": '));
});

test('formatBriefing produces a clean message with no urls', () => {
  const message = formatBriefing({
    sourceName: 'Ars Technica',
    publishedAt: Date.now() - 7_200_000,
    corroboration: 1,
    briefing: {
      headline: 'Something concrete happened today',
      body: 'A reasonably long body describing what happened in plain language for the reader.',
      whyItMatters: 'It changes how a thing works.',
    },
  });
  assert.ok(message.includes('*Something concrete happened today*'));
  assert.ok(message.includes('Why it matters:'));
  assert.ok(message.includes('Ars Technica'));
  assert.ok(message.includes('2h ago'));
  assert.ok(!/https?:\/\//.test(message));
});

test('formatBriefing credits corroborating outlets', () => {
  const message = formatBriefing({
    sourceName: 'The Verge',
    publishedAt: Date.now() - 60_000,
    corroboration: 3,
    briefing: { headline: 'Headline text here', body: 'Body text that is long enough to pass.', whyItMatters: '' },
  });
  assert.ok(message.includes('The Verge and 2 others'));
});

test('formatBriefing caps message length', () => {
  const message = formatBriefing({
    sourceName: 'S',
    publishedAt: Date.now(),
    corroboration: 1,
    briefing: { headline: 'H'.repeat(50), body: 'x'.repeat(9000), whyItMatters: 'y'.repeat(500) },
  });
  assert.ok(message.length <= 3900, `length was ${message.length}`);
});

test('phone normalisation strips formatting and builds a chat id', () => {
  assert.equal(normalisePhone('+91 98765 43210', 'test'), '919876543210');
  assert.equal(toChatId('919876543210'), '919876543210@c.us');
  assert.throws(() => normalisePhone('123', 'test'));
});

test('recovers a judgement truncated mid string', () => {
  const truncated =
    '{\n  "significance": 7,\n  "category": "security",\n  "reason": "Anthropic confirmed a major outage affecting Claude.ai, Claude Code, and Claude Cowork with specific start time (21:58 UTC), affected serv';
  const parsed = parseJsonStrict(truncated);
  assert.equal(parsed.significance, 7);
  assert.equal(parsed.category, 'security');
  assert.ok(parsed.reason.startsWith('Anthropic confirmed'));
});

test('recovers json truncated after a complete field', () => {
  const parsed = parseJsonStrict('{"significance": 8, "category": "open-source", "reason": "done",');
  assert.equal(parsed.significance, 8);
  assert.equal(parsed.category, 'open-source');
});

test('recovers a truncated nested array', () => {
  const parsed = parseJsonStrict('{"unsupportedClaims": ["first claim", "second cla');
  assert.ok(Array.isArray(parsed.unsupportedClaims));
  assert.equal(parsed.unsupportedClaims[0], 'first claim');
});

test('recovers when truncation lands on an escape character', () => {
  const parsed = parseJsonStrict('{"reason": "he said \\"hi\\" and then' + '\\');
  assert.ok(typeof parsed.reason === 'string');
});

test('does not corrupt already valid json', () => {
  assert.deepEqual(parseJsonStrict('{"a": 1, "b": [2, 3]}'), { a: 1, b: [2, 3] });
});

test('still rejects output with no json at all', () => {
  assert.throws(() => parseJsonStrict('the model refused to answer'));
});
