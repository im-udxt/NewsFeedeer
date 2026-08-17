import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../dist/store.js';
import { inQuietHours } from '../dist/pipeline.js';

function entry(key, sig, publishedAt = Date.now()) {
  return {
    dedupKey: key,
    headline: `Headline ${key}`,
    body: 'Body text for the briefing that is long enough to be realistic.',
    whyItMatters: 'It matters.',
    sourceName: 'Test Source',
    corroboration: 1,
    significance: sig,
    grounding: 1,
    publishedAt,
  };
}

test('enqueue and count', () => {
  const store = new Store(':memory:');
  assert.equal(store.pendingCount(), 0);
  store.enqueue(entry('a', 7));
  store.enqueue(entry('b', 9));
  assert.equal(store.pendingCount(), 2);
  store.close();
});

test('enqueue is idempotent for the same story', () => {
  const store = new Store(':memory:');
  store.enqueue(entry('a', 7));
  store.enqueue(entry('a', 7));
  assert.equal(store.pendingCount(), 1);
  store.close();
});

test('takePending returns most significant first and respects the limit', () => {
  const store = new Store(':memory:');
  store.enqueue(entry('low', 7));
  store.enqueue(entry('high', 10));
  store.enqueue(entry('mid', 8));
  const batch = store.takePending(2);
  assert.equal(batch.length, 2);
  assert.equal(batch[0].dedupKey, 'high');
  assert.equal(batch[1].dedupKey, 'mid');
  store.close();
});

test('takePending does not remove entries until told to', () => {
  const store = new Store(':memory:');
  store.enqueue(entry('a', 7));
  store.takePending(5);
  assert.equal(store.pendingCount(), 1);
  store.removePending('a');
  assert.equal(store.pendingCount(), 0);
  store.close();
});

test('queued entries round trip every field needed to render', () => {
  const store = new Store(':memory:');
  const published = Date.now() - 3_600_000;
  store.enqueue(entry('a', 7, published));
  const [got] = store.takePending(1);
  assert.equal(got.headline, 'Headline a');
  assert.equal(got.sourceName, 'Test Source');
  assert.equal(got.publishedAt, published);
  assert.equal(got.corroboration, 1);
  assert.ok(typeof got.queuedAt === 'number');
  store.close();
});

test('stale queued entries are pruned by publication age', () => {
  const store = new Store(':memory:');
  store.enqueue(entry('fresh', 7, Date.now() - 3_600_000));
  store.enqueue(entry('stale', 7, Date.now() - 80 * 3_600_000));
  const removed = store.prunePending(36);
  assert.equal(removed, 1);
  assert.equal(store.pendingCount(), 1);
  assert.equal(store.takePending(5)[0].dedupKey, 'fresh');
  store.close();
});

test('takePending with a zero budget returns nothing', () => {
  const store = new Store(':memory:');
  store.enqueue(entry('a', 7));
  assert.deepEqual(store.takePending(0), []);
  store.close();
});

test('quiet window wrapping midnight covers night and not daytime', () => {
  const IST_OFFSET_MINUTES = 330;
  const hourIST = (h) => new Date(Date.UTC(2026, 7, 17, 0, 0, 0) + (h * 60 - IST_OFFSET_MINUTES) * 60_000);
  assert.equal(inQuietHours(hourIST(20)), true, '20:00 IST should be quiet');
  assert.equal(inQuietHours(hourIST(23)), true, '23:00 IST should be quiet');
  assert.equal(inQuietHours(hourIST(2)), true, '02:00 IST should be quiet');
  assert.equal(inQuietHours(hourIST(5)), true, '05:00 IST should be quiet');
  assert.equal(inQuietHours(hourIST(6)), false, '06:00 IST should deliver');
  assert.equal(inQuietHours(hourIST(12)), false, '12:00 IST should deliver');
  assert.equal(inQuietHours(hourIST(18)), false, '18:00 IST should deliver');
  assert.equal(inQuietHours(hourIST(19)), true, '19:00 IST should be quiet');
});

test('a daily cap of zero means unlimited, not blocked', async () => {
  const { config } = await import('../dist/config.js');
  assert.equal(config.filter.maxMessagesPerDay, 0, 'default should be unlimited');
});

test('per run pacing still bounds a single burst', async () => {
  const { config } = await import('../dist/config.js');
  assert.ok(config.filter.maxMessagesPerRun >= 1 && config.filter.maxMessagesPerRun <= 12);
  assert.ok(config.filter.queueFlushPerRun >= config.filter.maxMessagesPerRun,
    'queue flush must be able to drain a full run plus backlog');
});

test('queue expiry outlives a full backlog drain', async () => {
  const { config } = await import('../dist/config.js');
  const runsPerDay = 12;
  const capacityPerDay = config.filter.queueFlushPerRun * runsPerDay;
  assert.ok(capacityPerDay > 50, `daily delivery capacity ${capacityPerDay} should exceed a heavy news day`);
  assert.ok(config.filter.queueMaxAgeHours >= 24, 'queued items must survive at least a day');
});
