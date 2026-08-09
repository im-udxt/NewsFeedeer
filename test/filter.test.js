import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreItem } from '../dist/filter/prefilter.js';
import { clusterItems } from '../dist/filter/cluster.js';

function item(overrides = {}) {
  return {
    sourceId: 'test',
    sourceName: 'Test Source',
    sourceWeight: 1.0,
    sourceKind: 'news',
    topics: ['ai-industry'],
    title: 'A generic technology headline about something',
    link: 'https://example.com/a',
    summary: '',
    publishedAt: Date.now() - 3_600_000,
    guid: 'g1',
    ...overrides,
  };
}

test('shopping and deal posts score far below threshold', () => {
  const scored = scoreItem(item({ title: 'Prime Day deal: save 40% off this laptop, cheapest price ever' }));
  assert.ok(scored.prefilterScore < 0, `score was ${scored.prefilterScore}`);
});

test('listicles are penalised', () => {
  const scored = scoreItem(item({ title: 'The 10 best laptops of 2026 you can buy right now' }));
  assert.ok(scored.prefilterScore < 3);
});

test('puzzle answers are heavily penalised', () => {
  const scored = scoreItem(item({ title: 'Wordle answer today, hints and puzzle solution' }));
  assert.ok(scored.prefilterScore < 0);
});

test('a major open source model launch scores well above threshold', () => {
  const scored = scoreItem(
    item({ title: 'Meta open-sources a 30B agentic model under Apache 2.0 with benchmark results' }),
  );
  assert.ok(scored.prefilterScore > 3, `score was ${scored.prefilterScore}`);
});

test('a critical exploited vulnerability scores highly', () => {
  const scored = scoreItem(
    item({ title: 'Critical CVE-2026-1234 zero-day actively exploited, remote root access on macOS' }),
  );
  assert.ok(scored.prefilterScore > 3, `score was ${scored.prefilterScore}`);
});

test('recency contributes to the score', () => {
  const fresh = scoreItem(item({ publishedAt: Date.now() - 60_000 }));
  const stale = scoreItem(item({ publishedAt: Date.now() - 60 * 3_600_000 }));
  assert.ok(fresh.prefilterScore > stale.prefilterScore);
});

test('scoring is deterministic', () => {
  const base = item({ title: 'NVIDIA announces new GPU architecture with benchmark records' });
  assert.equal(scoreItem(base).prefilterScore, scoreItem(base).prefilterScore);
});

test('clustering groups the same story reported by different outlets', () => {
  const a = scoreItem(
    item({
      sourceName: 'Outlet A',
      title: 'NVIDIA announces Rubin GPU architecture with record inference throughput',
      link: 'https://a.com/rubin',
    }),
  );
  const b = scoreItem(
    item({
      sourceName: 'Outlet B',
      title: 'NVIDIA announces Rubin GPU architecture, record inference throughput claimed',
      link: 'https://b.com/rubin',
    }),
  );
  const c = scoreItem(
    item({
      sourceName: 'Outlet C',
      title: 'Kubernetes 1.36 released with sidecar container improvements',
      link: 'https://c.com/k8s',
    }),
  );

  const clusters = clusterItems([a, b, c]);
  assert.equal(clusters.length, 2);
  const rubin = clusters.find((cluster) => cluster.corroboration === 2);
  assert.ok(rubin, 'expected a cluster with two outlets');
  assert.equal(rubin.alsoReportedBy.length, 1);
});

test('clustering treats identical urls as one story', () => {
  const a = scoreItem(item({ sourceName: 'A', title: 'Totally different words here friend', link: 'https://x.com/p' }));
  const b = scoreItem(item({ sourceName: 'B', title: 'Nothing alike whatsoever colleague', link: 'https://x.com/p' }));
  assert.equal(clusterItems([a, b]).length, 1);
});

test('clustering handles an empty input', () => {
  assert.deepEqual(clusterItems([]), []);
});
